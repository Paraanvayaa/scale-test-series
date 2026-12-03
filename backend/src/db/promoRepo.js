const config = require('../config');
const { normalizePromoCode, isValidPromoFormat, extractTrailingDiscount } = require('../utils/promo');

const ADMIN_ROLES = ['SUPER_ADMIN', 'ADMIN', 'SUPPORT'];

function validatePromoRecord({ promoRow, productCode, now = new Date(), activePendingCount = 0 }) {
  if (!promoRow || promoRow.deleted_at) {
    return { valid: false, reason: 'NOT_FOUND' };
  }
  if (!promoRow.created_by_admin_id || !ADMIN_ROLES.includes(promoRow.admin_role)) {
    return { valid: false, reason: 'UNAUTHORIZED_CREATOR' };
  }
  if (promoRow.status !== 'active') {
    return { valid: false, reason: 'INACTIVE_CODE' };
  }
  if (!promoRow.salesperson_id || promoRow.salesperson_status !== 'active') {
    return { valid: false, reason: 'INACTIVE_SALESPERSON' };
  }
  if (promoRow.product_code !== productCode) {
    return { valid: false, reason: 'PRODUCT_MISMATCH' };
  }
  if (promoRow.valid_from && now < new Date(promoRow.valid_from)) {
    return { valid: false, reason: 'NOT_STARTED' };
  }
  if (promoRow.expires_at && now > new Date(promoRow.expires_at)) {
    return { valid: false, reason: 'EXPIRED' };
  }
  if (promoRow.max_redemptions !== null && promoRow.max_redemptions !== undefined) {
    const used = Number(promoRow.successful_redemptions || 0) + Number(activePendingCount || 0);
    if (used >= Number(promoRow.max_redemptions)) {
      return { valid: false, reason: 'LIMIT_REACHED' };
    }
  }

  // Only after all existence, authorization, and eligibility checks pass: extract and verify trailing numeric discount
  const extracted = extractTrailingDiscount(
    promoRow.code,
    config.product.pricePaise,
    config.product.minPayablePaise
  );
  if (!extracted.ok) {
    return { valid: false, reason: extracted.error || 'INVALID_DISCOUNT' };
  }
  if (extracted.discountPaise !== Number(promoRow.discount_value_paise)) {
    return { valid: false, reason: 'DISCOUNT_MISMATCH' };
  }

  return { valid: true, promo: promoRow, pricing: extracted };
}

function createPromoRepo(dbPool) {
  return {
    async validatePromoForCheckout({ code, productCode = config.product.code }) {
      const normalized = normalizePromoCode(code);
      if (!isValidPromoFormat(normalized)) {
        return { valid: false, reason: 'INVALID_FORMAT' };
      }

      const res = await dbPool.query(
        `SELECT p.*, s.name AS salesperson_name, s.status AS salesperson_status, adm.role AS admin_role
         FROM public.scale_promo_codes p
         JOIN public.scale_salespersons s ON p.salesperson_id = s.id
         LEFT JOIN public.scale_users adm ON p.created_by_admin_id = adm.id
         WHERE UPPER(p.code) = $1 AND p.deleted_at IS NULL`,
        [normalized]
      );

      if (res.rows.length === 0) {
        return { valid: false, reason: 'NOT_FOUND' };
      }

      const promoRow = res.rows[0];
      const pendingRes = await dbPool.query(
        `SELECT count(*)::int AS cnt
         FROM public.scale_promo_redemptions
         WHERE promo_code_id = $1 AND status = 'pending' AND created_at > now() - interval '15 minutes'`,
        [promoRow.id]
      );
      const activePendingCount = pendingRes.rows[0]?.cnt || 0;

      return validatePromoRecord({
        promoRow,
        productCode,
        now: new Date(),
        activePendingCount
      });
    },

    async reservePromoOrderTransaction({ userId, rawPromoCode, productCode = config.product.code, currency = 'INR', createExternalOrderFn }) {
      const client = await dbPool.connect();
      try {
        await client.query('BEGIN');

        let originalAmountPaise = config.product.pricePaise;
        let discountAmountPaise = 0;
        let finalAmountPaise = config.product.pricePaise;
        let promoRow = null;

        if (rawPromoCode && String(rawPromoCode).trim()) {
          const normalized = normalizePromoCode(String(rawPromoCode));
          if (!isValidPromoFormat(normalized)) {
            const err = new Error('This promo code is invalid or unavailable. Please check the code and try again.');
            err.code = 'PROMO_INVALID';
            err.status = 400;
            throw err;
          }

          const res = await client.query(
            `SELECT p.*, s.name AS salesperson_name, s.status AS salesperson_status, adm.role AS admin_role
             FROM public.scale_promo_codes p
             JOIN public.scale_salespersons s ON p.salesperson_id = s.id
             LEFT JOIN public.scale_users adm ON p.created_by_admin_id = adm.id
             WHERE UPPER(p.code) = $1 AND p.deleted_at IS NULL
             FOR UPDATE OF p`,
            [normalized]
          );

          if (res.rows.length === 0) {
            const err = new Error('This promo code is invalid or unavailable. Please check the code and try again.');
            err.code = 'PROMO_INVALID';
            err.status = 400;
            throw err;
          }

          promoRow = res.rows[0];
          const pendingRes = await client.query(
            `SELECT count(*)::int AS cnt
             FROM public.scale_promo_redemptions
             WHERE promo_code_id = $1 AND status = 'pending' AND created_at > now() - interval '15 minutes'`,
            [promoRow.id]
          );

          const check = validatePromoRecord({
            promoRow,
            productCode,
            now: new Date(),
            activePendingCount: pendingRes.rows[0]?.cnt || 0
          });

          if (!check.valid) {
            const err = new Error('This promo code is invalid or unavailable. Please check the code and try again.');
            err.code = 'PROMO_INVALID';
            err.status = 400;
            throw err;
          }

          originalAmountPaise = check.pricing.originalPaise;
          discountAmountPaise = check.pricing.discountPaise;
          finalAmountPaise = check.pricing.finalPaise;
        }

        const orderId = await createExternalOrderFn({
          amountPaise: finalAmountPaise,
          currency,
          promoCodeSnapshot: promoRow ? promoRow.code : null
        });

        const orderRes = await client.query(
          `INSERT INTO public.scale_orders (
             user_id, order_id, amount_paise, currency, product_code,
             original_amount_paise, discount_amount_paise, final_amount_paise,
             promo_code_id, promo_code_snapshot, salesperson_id, salesperson_name_snapshot
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           RETURNING *`,
          [
            userId,
            orderId,
            finalAmountPaise,
            currency,
            productCode,
            originalAmountPaise,
            discountAmountPaise,
            finalAmountPaise,
            promoRow ? promoRow.id : null,
            promoRow ? promoRow.code : null,
            promoRow ? promoRow.salesperson_id : null,
            promoRow ? promoRow.salesperson_name : null
          ]
        );

        if (promoRow) {
          await client.query(
            `INSERT INTO public.scale_promo_redemptions (
               promo_code_id, salesperson_id, student_user_id, order_id,
               product_code, original_amount_paise, discount_amount_paise, final_amount_paise,
               promo_code_snapshot, salesperson_name_snapshot, status
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending')`,
            [
              promoRow.id,
              promoRow.salesperson_id,
              userId,
              orderId,
              productCode,
              originalAmountPaise,
              discountAmountPaise,
              finalAmountPaise,
              promoRow.code,
              promoRow.salesperson_name
            ]
          );
        }

        await client.query('COMMIT');
        return {
          order: orderRes.rows[0],
          originalAmountPaise,
          discountAmountPaise,
          finalAmountPaise,
          promoCode: promoRow ? promoRow.code : null
        };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },

    async markOrderFailedOrExpired({ orderId, userId, reasonStatus = 'failed' }) {
      const safeStatus = ['failed', 'expired'].includes(reasonStatus) ? reasonStatus : 'failed';
      const client = await dbPool.connect();
      try {
        await client.query('BEGIN');
        const ordRes = await client.query(
          `UPDATE public.scale_orders
           SET status = $1, updated_at = timezone('utc'::text, now())
           WHERE order_id = $2 AND user_id = $3 AND status = 'created'
           RETURNING order_id`,
          [safeStatus, orderId, userId]
        );
        if (ordRes.rowCount > 0) {
          await client.query(
            `UPDATE public.scale_promo_redemptions
             SET status = $1, updated_at = timezone('utc'::text, now())
             WHERE order_id = $2 AND status = 'pending'`,
            [safeStatus, orderId]
          );
        }
        await client.query('COMMIT');
        return ordRes.rowCount > 0;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },

    async handlePaymentRefund({ orderId, paymentId = null }) {
      const client = await dbPool.connect();
      try {
        await client.query('BEGIN');

        let resolvedOrderId = orderId || null;
        if (!resolvedOrderId && paymentId) {
          const lookup = await client.query(
            `SELECT order_id FROM public.scale_payments WHERE payment_id = $1 LIMIT 1`,
            [paymentId]
          );
          if (lookup.rows[0]) resolvedOrderId = lookup.rows[0].order_id;
        }

        if (paymentId) {
          await client.query(
            `UPDATE public.scale_payments SET status = 'refunded' WHERE payment_id = $1`,
            [paymentId]
          );
        } else if (resolvedOrderId) {
          await client.query(
            `UPDATE public.scale_payments SET status = 'refunded' WHERE order_id = $1`,
            [resolvedOrderId]
          );
        }

        if (resolvedOrderId) {
          await client.query(
            `UPDATE public.scale_orders SET status = 'refunded', updated_at = timezone('utc'::text, now()) WHERE order_id = $1`,
            [resolvedOrderId]
          );
          await client.query(
            `UPDATE public.scale_user_entitlements SET status = 'revoked' WHERE granted_via_order_id = $1 AND status = 'active'`,
            [resolvedOrderId]
          );
          const redRes = await client.query(
            `UPDATE public.scale_promo_redemptions
             SET status = 'refunded', updated_at = timezone('utc'::text, now())
             WHERE order_id = $1 AND status = 'paid'
             RETURNING promo_code_id`,
            [resolvedOrderId]
          );
          if (redRes.rowCount > 0 && redRes.rows[0].promo_code_id) {
            await client.query(
              `UPDATE public.scale_promo_codes
               SET successful_redemptions = GREATEST(0, successful_redemptions - 1),
                   updated_at = timezone('utc'::text, now())
               WHERE id = $1`,
              [redRes.rows[0].promo_code_id]
            );
          }
        }
        await client.query('COMMIT');
        return true;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },

    // ------------------------------------------------------------------
    // ADMIN: SALESPERSONS MANAGEMENT
    // ------------------------------------------------------------------
    async getSalespersons() {
      const res = await dbPool.query(`
        SELECT
          sp.*,
          (SELECT count(*)::int FROM public.scale_promo_codes pc WHERE pc.salesperson_id = sp.id AND pc.deleted_at IS NULL) AS assigned_codes_count,
          (SELECT count(*)::int FROM public.scale_orders o WHERE o.salesperson_id = sp.id AND o.status = 'paid') AS verified_purchases,
          (SELECT coalesce(sum(o.final_amount_paise), 0)::bigint FROM public.scale_orders o WHERE o.salesperson_id = sp.id AND o.status = 'paid') AS revenue_paise,
          (SELECT coalesce(sum(o.discount_amount_paise), 0)::bigint FROM public.scale_orders o WHERE o.salesperson_id = sp.id AND o.status = 'paid') AS discounts_paise
        FROM public.scale_salespersons sp
        ORDER BY sp.created_at DESC
      `);
      return res.rows.map(r => ({
        ...r,
        revenue_inr: Number(r.revenue_paise || 0) / 100,
        discounts_inr: Number(r.discounts_paise || 0) / 100
      }));
    },

    async getSalespersonById(id) {
      const res = await dbPool.query('SELECT * FROM public.scale_salespersons WHERE id = $1', [id]);
      return res.rows[0] || null;
    },

    async createSalesperson({ name, referenceCode, email = null, phone = null, status = 'active', adminId }) {
      const cleanRef = String(referenceCode || '').trim().toUpperCase();
      try {
        const res = await dbPool.query(
          `INSERT INTO public.scale_salespersons (name, reference_code, email, phone, status, created_by_admin_id)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING *`,
          [name.trim(), cleanRef, email ? email.trim() : null, phone ? phone.trim() : null, status, adminId]
        );
        return res.rows[0];
      } catch (err) {
        if (err.code === '23505') {
          const e = new Error('A salesperson with this reference code already exists.');
          e.code = 'DUPLICATE_REFERENCE';
          e.status = 409;
          throw e;
        }
        throw err;
      }
    },

    async updateSalesperson({ id, name, referenceCode, email, phone, status }) {
      const existing = await this.getSalespersonById(id);
      if (!existing) return null;

      const nextName = name !== undefined ? name.trim() : existing.name;
      const nextRef = referenceCode !== undefined ? String(referenceCode).trim().toUpperCase() : existing.reference_code;
      const nextEmail = email !== undefined ? (email ? email.trim() : null) : existing.email;
      const nextPhone = phone !== undefined ? (phone ? phone.trim() : null) : existing.phone;
      const nextStatus = status !== undefined ? status : existing.status;

      try {
        const res = await dbPool.query(
          `UPDATE public.scale_salespersons
           SET name = $1, reference_code = $2, email = $3, phone = $4, status = $5, updated_at = timezone('utc'::text, now())
           WHERE id = $6
           RETURNING *`,
          [nextName, nextRef, nextEmail, nextPhone, nextStatus, id]
        );
        return res.rows[0];
      } catch (err) {
        if (err.code === '23505') {
          const e = new Error('A salesperson with this reference code already exists.');
          e.code = 'DUPLICATE_REFERENCE';
          e.status = 409;
          throw e;
        }
        throw err;
      }
    },

    // ------------------------------------------------------------------
    // ADMIN: PROMO CODES MANAGEMENT
    // ------------------------------------------------------------------
    async getPromoCodes({ search = '', salespersonId = '', status = '', page = 1, limit = 50 }) {
      const offset = (page - 1) * limit;
      const conditions = ['p.deleted_at IS NULL'];
      const params = [];

      if (search) {
        params.push(`%${search.trim().toUpperCase()}%`);
        conditions.push(`(UPPER(p.code) ILIKE $${params.length} OR UPPER(sp.name) ILIKE $${params.length})`);
      }
      if (salespersonId) {
        params.push(salespersonId);
        conditions.push(`p.salesperson_id = $${params.length}`);
      }
      if (status && ['active', 'inactive'].includes(status)) {
        params.push(status);
        conditions.push(`p.status = $${params.length}`);
      }

      const whereClause = 'WHERE ' + conditions.join(' AND ');
      const countRes = await dbPool.query(
        `SELECT count(*)::int AS total
         FROM public.scale_promo_codes p
         JOIN public.scale_salespersons sp ON p.salesperson_id = sp.id
         ${whereClause}`,
        params
      );

      params.push(limit);
      const limitParam = `$${params.length}`;
      params.push(offset);
      const offsetParam = `$${params.length}`;

      const rowsRes = await dbPool.query(
        `SELECT p.*,
                sp.name AS salesperson_name,
                sp.reference_code AS salesperson_reference_code,
                sp.status AS salesperson_status,
                adm.email AS created_by_admin_email
         FROM public.scale_promo_codes p
         JOIN public.scale_salespersons sp ON p.salesperson_id = sp.id
         LEFT JOIN public.scale_users adm ON p.created_by_admin_id = adm.id
         ${whereClause}
         ORDER BY p.created_at DESC
         LIMIT ${limitParam} OFFSET ${offsetParam}`,
        params
      );

      const originalPaise = config.product.pricePaise;
      const codes = rowsRes.rows.map(r => {
        const discountPaise = Number(r.discount_value_paise);
        const finalPaise = Math.max(config.product.minPayablePaise, originalPaise - discountPaise);
        return {
          ...r,
          discount_inr: discountPaise / 100,
          original_price_inr: originalPaise / 100,
          final_price_inr: finalPaise / 100
        };
      });

      const total = countRes.rows[0]?.total || 0;
      return {
        promoCodes: codes,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1
      };
    },

    async getPromoCodeById(id) {
      const res = await dbPool.query(
        `SELECT p.*, sp.name AS salesperson_name
         FROM public.scale_promo_codes p
         JOIN public.scale_salespersons sp ON p.salesperson_id = sp.id
         WHERE p.id = $1 AND p.deleted_at IS NULL`,
        [id]
      );
      return res.rows[0] || null;
    },

    async createPromoCode({ code, salespersonId, productCode = config.product.code, discountValuePaise, maxRedemptions = null, validFrom = null, expiresAt = null, status = 'active', adminId }) {
      try {
        const res = await dbPool.query(
          `INSERT INTO public.scale_promo_codes (
             code, salesperson_id, product_code, discount_type, discount_value_paise,
             max_redemptions, valid_from, expires_at, status, created_by_admin_id
           )
           VALUES ($1, $2, $3, 'FIXED_AMOUNT', $4, $5, $6, $7, $8, $9)
           RETURNING *`,
          [code, salespersonId, productCode, discountValuePaise, maxRedemptions, validFrom, expiresAt, status, adminId]
        );
        return res.rows[0];
      } catch (err) {
        if (err.code === '23505') {
          const e = new Error(`Promo code "${code}" already exists.`);
          e.code = 'DUPLICATE_PROMO_CODE';
          e.status = 409;
          throw e;
        }
        throw err;
      }
    },

    async updatePromoCode({ id, salespersonId, maxRedemptions, validFrom, expiresAt, status }) {
      const existing = await this.getPromoCodeById(id);
      if (!existing) return null;

      const nextSp = salespersonId !== undefined ? salespersonId : existing.salesperson_id;
      const nextMax = maxRedemptions !== undefined ? maxRedemptions : existing.max_redemptions;
      const nextFrom = validFrom !== undefined ? validFrom : existing.valid_from;
      const nextExp = expiresAt !== undefined ? expiresAt : existing.expires_at;
      const nextStatus = status !== undefined ? status : existing.status;

      const res = await dbPool.query(
        `UPDATE public.scale_promo_codes
         SET salesperson_id = $1, max_redemptions = $2, valid_from = $3, expires_at = $4, status = $5, updated_at = timezone('utc'::text, now())
         WHERE id = $6 AND deleted_at IS NULL
         RETURNING *`,
        [nextSp, nextMax, nextFrom, nextExp, nextStatus, id]
      );
      return res.rows[0] || null;
    },

    async softDeletePromoCode({ id }) {
      const res = await dbPool.query(
        `UPDATE public.scale_promo_codes
         SET deleted_at = timezone('utc'::text, now()), status = 'inactive', updated_at = timezone('utc'::text, now())
         WHERE id = $1 AND deleted_at IS NULL
         RETURNING *`,
        [id]
      );
      return res.rows[0] || null;
    },

    async getPromoRedemptions({ promoCodeId, limit = 50 }) {
      const res = await dbPool.query(
        `SELECT r.*, u.phone AS student_phone, u.email AS student_email, u.full_name AS student_name
         FROM public.scale_promo_redemptions r
         JOIN public.scale_users u ON r.student_user_id = u.id
         WHERE r.promo_code_id = $1
         ORDER BY r.created_at DESC
         LIMIT $2`,
        [promoCodeId, limit]
      );
      return res.rows.map(r => ({
        ...r,
        original_amount_inr: Number(r.original_amount_paise) / 100,
        discount_amount_inr: Number(r.discount_amount_paise) / 100,
        final_amount_inr: Number(r.final_amount_paise) / 100
      }));
    },

    // ------------------------------------------------------------------
    // ADMIN: SALES OVERVIEW & ATTRIBUTION REPORTS
    // ------------------------------------------------------------------
    async getSalesOverview() {
      const [ordersStats, refundedStats, spCount, pcCount] = await Promise.all([
        dbPool.query(`
          SELECT
            count(*) FILTER (WHERE p.status = 'captured')::int AS total_verified_purchases,
            count(*) FILTER (WHERE p.status = 'captured' AND o.promo_code_snapshot IS NULL)::int AS standard_price_purchases,
            count(*) FILTER (WHERE p.status = 'captured' AND o.promo_code_snapshot IS NOT NULL)::int AS promo_code_purchases,
            coalesce(sum(p.amount_paise) FILTER (WHERE p.status = 'captured'), 0)::bigint AS total_revenue_paise,
            coalesce(sum(o.discount_amount_paise) FILTER (WHERE p.status = 'captured'), 0)::bigint AS total_discounts_paise
          FROM public.scale_payments p
          JOIN public.scale_orders o ON p.order_id = o.order_id
        `),
        dbPool.query(`
          SELECT
            count(*)::int AS refunded_purchases,
            coalesce(sum(amount_paise), 0)::bigint AS refunded_revenue_paise
          FROM public.scale_payments
          WHERE status = 'refunded'
        `),
        dbPool.query(`SELECT count(*)::int AS active_salespersons FROM public.scale_salespersons WHERE status = 'active'`),
        dbPool.query(`SELECT count(*)::int AS active_promo_codes FROM public.scale_promo_codes WHERE status = 'active' AND deleted_at IS NULL`)
      ]);

      const o = ordersStats.rows[0] || {};
      const rf = refundedStats.rows[0] || {};
      return {
        totalVerifiedPurchases: o.total_verified_purchases || 0,
        standardPricePurchases: o.standard_price_purchases || 0,
        promoCodePurchases: o.promo_code_purchases || 0,
        totalCollectedRevenueINR: Number(o.total_revenue_paise || 0) / 100,
        totalDiscountsGrantedINR: Number(o.total_discounts_paise || 0) / 100,
        refundedPurchases: rf.refunded_purchases || 0,
        refundedRevenueINR: Number(rf.refunded_revenue_paise || 0) / 100,
        activeSalespersons: spCount.rows[0]?.active_salespersons || 0,
        activePromoCodes: pcCount.rows[0]?.active_promo_codes || 0
      };
    },

    async getSalesReports({ startDate = '', endDate = '', salespersonId = '', promoCodeId = '', status = '', page = 1, limit = 50 }) {
      const offset = (page - 1) * limit;
      const conditions = ["p.status IN ('captured', 'refunded')"];
      const params = [];

      if (status && ['captured', 'refunded'].includes(status)) {
        params.push(status);
        conditions.push(`p.status = $${params.length}`);
      }
      if (startDate) {
        params.push(startDate);
        conditions.push(`p.created_at >= $${params.length}::timestamptz`);
      }
      if (endDate) {
        params.push(endDate);
        conditions.push(`p.created_at <= $${params.length}::timestamptz`);
      }
      if (salespersonId) {
        params.push(salespersonId);
        conditions.push(`o.salesperson_id = $${params.length}`);
      }
      if (promoCodeId) {
        params.push(promoCodeId);
        conditions.push(`o.promo_code_id = $${params.length}`);
      }

      const whereClause = 'WHERE ' + conditions.join(' AND ');

      const [salespersonPerf, promoPerf, detailsCount, detailsRows] = await Promise.all([
        dbPool.query(`
          SELECT
            coalesce(o.salesperson_name_snapshot, 'Direct (No Promo)') AS salesperson_name,
            o.salesperson_id,
            count(*) FILTER (WHERE p.status = 'captured')::int AS verified_purchases,
            count(*) FILTER (WHERE p.status = 'refunded')::int AS refunded_purchases,
            coalesce(sum(p.amount_paise) FILTER (WHERE p.status = 'captured'), 0)::bigint AS revenue_paise,
            coalesce(sum(o.discount_amount_paise) FILTER (WHERE p.status = 'captured'), 0)::bigint AS discount_paise
          FROM public.scale_payments p
          JOIN public.scale_orders o ON p.order_id = o.order_id
          ${whereClause}
          GROUP BY o.salesperson_id, coalesce(o.salesperson_name_snapshot, 'Direct (No Promo)')
          ORDER BY revenue_paise DESC
        `, params),
        dbPool.query(`
          SELECT
            coalesce(o.promo_code_snapshot, 'STANDARD') AS promo_code,
            coalesce(o.salesperson_name_snapshot, 'Direct') AS salesperson_name,
            count(*) FILTER (WHERE p.status = 'captured')::int AS verified_purchases,
            count(*) FILTER (WHERE p.status = 'refunded')::int AS refunded_purchases,
            coalesce(sum(p.amount_paise) FILTER (WHERE p.status = 'captured'), 0)::bigint AS revenue_paise,
            coalesce(sum(o.discount_amount_paise) FILTER (WHERE p.status = 'captured'), 0)::bigint AS discount_paise
          FROM public.scale_payments p
          JOIN public.scale_orders o ON p.order_id = o.order_id
          ${whereClause}
          GROUP BY coalesce(o.promo_code_snapshot, 'STANDARD'), coalesce(o.salesperson_name_snapshot, 'Direct')
          ORDER BY verified_purchases DESC, revenue_paise DESC
        `, params),
        dbPool.query(`
          SELECT count(*)::int AS total
          FROM public.scale_payments p
          JOIN public.scale_orders o ON p.order_id = o.order_id
          ${whereClause}
        `, params),
        (() => {
          const rowParams = [...params, limit, offset];
          return dbPool.query(`
            SELECT
              p.payment_id,
              p.order_id,
              p.status AS payment_status,
              p.method,
              p.verified_at,
              p.created_at,
              u.phone AS student_phone,
              u.email AS student_email,
              u.full_name AS student_name,
              coalesce(o.original_amount_paise, o.amount_paise) AS original_amount_paise,
              coalesce(o.discount_amount_paise, 0) AS discount_amount_paise,
              coalesce(o.final_amount_paise, p.amount_paise) AS final_amount_paise,
              o.promo_code_snapshot,
              o.salesperson_name_snapshot
            FROM public.scale_payments p
            JOIN public.scale_orders o ON p.order_id = o.order_id
            JOIN public.scale_users u ON o.user_id = u.id
            ${whereClause}
            ORDER BY p.created_at DESC
            LIMIT $${params.length + 1} OFFSET $${params.length + 2}
          `, rowParams);
        })()
      ]);

      const total = detailsCount.rows[0]?.total || 0;
      const purchases = detailsRows.rows.map(r => ({
        ...r,
        original_amount_inr: Number(r.original_amount_paise) / 100,
        discount_amount_inr: Number(r.discount_amount_paise) / 100,
        final_amount_inr: Number(r.final_amount_paise) / 100
      }));

      const totalRevPaise = salespersonPerf.rows.reduce((acc, r) => acc + Number(r.revenue_paise || 0), 0);
      const totalVerified = salespersonPerf.rows.reduce((acc, r) => acc + Number(r.verified_purchases || 0), 0);

      return {
        averageOrderValueINR: totalVerified > 0 ? Math.round((totalRevPaise / totalVerified)) / 100 : 0,
        salespersonPerformance: salespersonPerf.rows.map(r => ({
          ...r,
          revenue_inr: Number(r.revenue_paise || 0) / 100,
          discount_inr: Number(r.discount_paise || 0) / 100
        })),
        promoPerformance: promoPerf.rows.map(r => ({
          ...r,
          revenue_inr: Number(r.revenue_paise || 0) / 100,
          discount_inr: Number(r.discount_paise || 0) / 100
        })),
        purchases,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1
      };
    }
  };
}

module.exports = {
  createPromoRepo,
  validatePromoRecord
};

