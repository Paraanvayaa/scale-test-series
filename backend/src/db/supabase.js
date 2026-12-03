const { Pool } = require('pg');
const crypto = require('crypto');
const config = require('../config');
const { normalizePhone } = require('../utils/phone');
const { createPromoRepo } = require('./promoRepo');

const supabaseUrl = config.supabase.url?.trim();
const dbUrl = config.supabase.databaseUrl?.trim();

if (!supabaseUrl || !supabaseUrl.startsWith('https://') || supabaseUrl.includes('mock-supabase.local')) {
  throw new Error('[Database FATAL] Valid SUPABASE_URL environment variable is required. In-memory fallback is disabled.');
}

if (!dbUrl) {
  throw new Error('[Database FATAL] DATABASE_URL environment variable is required. In-memory fallback is disabled.');
}

let dbPool;
try {
  dbPool = new Pool({
    connectionString: dbUrl,
    ssl: { rejectUnauthorized: false },
    max: 15,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
  });

  dbPool.on('error', (err) => {
    console.error('[Database Pool Error]:', err.message);
  });

  console.log('[Database] Initialized Supabase PostgreSQL connection pool.');
} catch (err) {
  throw new Error(`[Database FATAL] Failed to initialize PostgreSQL pool: ${err.message}`);
}

// ====================================================================
// Database Service Interface (PostgreSQL Only - Fail-Closed)
// ====================================================================
const db = {
  isConfigured: () => Boolean(dbPool && supabaseUrl && dbUrl),
  pool: dbPool,

  async verifyConnection() {
    await dbPool.query('SELECT 1');
    return true;
  },

  async replaceUserSession({ userId, rawToken, deviceInfo, ipAddress }) {
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const res = await dbPool.query(
      'SELECT * FROM public.scale_replace_user_session($1, $2, $3, $4)',
      [userId, tokenHash, deviceInfo, ipAddress]
    );
    return {
      newSessionId: res.rows[0]?.new_session_id,
      revokedSessionId: res.rows[0]?.revoked_session_id
    };
  },

  async getActiveSessionByToken(rawToken) {
    if (!rawToken) return null;
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

    const res = await dbPool.query(
      'SELECT * FROM public.scale_user_sessions WHERE token_hash = $1',
      [tokenHash]
    );
    if (res.rows.length === 0) return null;
    const session = res.rows[0];
    if (session.is_active) {
      await dbPool.query(
        'UPDATE public.scale_user_sessions SET last_seen_at = now() WHERE id = $1',
        [session.id]
      );
      return { ...session, is_valid: true };
    }
    return { ...session, is_valid: false, reason: session.revocation_reason || 'REVOKED' };
  },

  async revokeSessionByToken(rawToken, reason = 'USER_LOGOUT') {
    if (!rawToken) return false;
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const res = await dbPool.query(
      'UPDATE public.scale_user_sessions SET is_active = false, revoked_at = now(), revocation_reason = $1 WHERE token_hash = $2 AND is_active = true',
      [reason, tokenHash]
    );
    return res.rowCount > 0;
  },

  async revokeSessionById(sessionId, reason = 'ADMIN_REVOKED') {
    const res = await dbPool.query(
      'UPDATE public.scale_user_sessions SET is_active = false, revoked_at = now(), revocation_reason = $1 WHERE id = $2 AND is_active = true',
      [reason, sessionId]
    );
    return res.rowCount > 0;
  },

  async revokeAllUserSessions(userId, reason = 'PASSWORD_CHANGED') {
    const res = await dbPool.query(
      'SELECT public.scale_revoke_all_user_sessions($1, $2) as count',
      [userId, reason]
    );
    return res.rows[0]?.count || 0;
  },

  async createOrder({ userId, orderId, amountPaise, currency = 'INR', productCode }) {
    const res = await dbPool.query(
      `INSERT INTO public.scale_orders (user_id, order_id, amount_paise, currency, product_code)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [userId, orderId, amountPaise, currency, productCode]
    );
    return res.rows[0];
  },

  async getOrderByOrderId(orderId) {
    const res = await dbPool.query(
      'SELECT * FROM public.scale_orders WHERE order_id = $1',
      [orderId]
    );
    return res.rows[0] || null;
  },

  async hasActiveEntitlement(userId, productCode) {
    const res = await dbPool.query(
      'SELECT id FROM public.scale_user_entitlements WHERE user_id = $1 AND product_code = $2 AND status = $3',
      [userId, productCode, 'active']
    );
    return res.rows.length > 0;
  },

  async activateEntitlementIdempotent(params) {
    await dbPool.query(
      'SELECT public.scale_activate_entitlement_idempotent($1, $2, $3, $4, $5, $6, $7, $8)',
      [
        params.userId,
        params.orderId,
        params.paymentId,
        params.amountPaise,
        params.currency || 'INR',
        params.method || 'unknown',
        params.signature || null,
        JSON.stringify(params.rawPayload || {})
      ]
    );
    return true;
  },

  async registerUser({ phone = null, email = null, password, fullName, role = 'STUDENT', targetExamination }) {
    const passwordHash = crypto.createHash('sha256').update(password).digest('hex');
    const cleanPhone = phone ? normalizePhone(phone) : null;
    const cleanEmail = email ? email.toLowerCase().trim() : null;

    if (!cleanPhone && !cleanEmail) {
      const err = new Error('A valid mobile number or email is required.');
      err.code = 'INVALID_INPUT';
      throw err;
    }

    try {
      const res = await dbPool.query(
        `INSERT INTO public.scale_users (email, phone, password_hash, full_name, role, target_examination)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, email, phone, full_name, role, target_examination, account_status, profile_completion_status`,
        [cleanEmail, cleanPhone, passwordHash, fullName || 'NEET Aspirant', role, targetExamination || null]
      );
      return res.rows[0];
    } catch (err) {
      if (err.code === '23505') {
        const error = new Error('User already exists');
        error.code = 'USER_EXISTS';
        throw error;
      }
      throw err;
    }
  },

  async authenticateUser({ phone = null, email = null, password }) {
    const passwordHash = crypto.createHash('sha256').update(password).digest('hex');

    let res;
    if (phone) {
      const cleanPhone = normalizePhone(phone);
      if (!cleanPhone) {
        const err = new Error('Invalid credentials');
        err.code = 'INVALID_CREDENTIALS';
        throw err;
      }
      res = await dbPool.query(
        'SELECT id, email, phone, full_name, role, is_suspended, suspension_reason, password_hash FROM public.scale_users WHERE phone = $1 AND deleted_at IS NULL',
        [cleanPhone]
      );
    } else if (email) {
      res = await dbPool.query(
        'SELECT id, email, phone, full_name, role, is_suspended, suspension_reason, password_hash FROM public.scale_users WHERE lower(email) = lower($1) AND deleted_at IS NULL',
        [email]
      );
    } else {
      const err = new Error('Invalid credentials');
      err.code = 'INVALID_CREDENTIALS';
      throw err;
    }

    if (res.rows.length === 0 || res.rows[0].password_hash !== passwordHash) {
      const err = new Error('Invalid credentials');
      err.code = 'INVALID_CREDENTIALS';
      throw err;
    }
    const { password_hash, ...userWithoutHash } = res.rows[0];
    return userWithoutHash;
  },

  async getUserById(userId) {
    const res = await dbPool.query(
      'SELECT id, email, phone, full_name, role, is_suspended, suspension_reason, created_at, target_examination, account_status, profile_completion_status FROM public.scale_users WHERE id = $1 AND deleted_at IS NULL',
      [userId]
    );
    return res.rows[0] || null;
  },

  async getUserByEmail(email) {
    if (!email) return null;
    const res = await dbPool.query(
      'SELECT id, email, phone, full_name, role, is_suspended, suspension_reason, created_at, target_examination, account_status, profile_completion_status FROM public.scale_users WHERE lower(email) = lower($1) AND deleted_at IS NULL',
      [email.trim()]
    );
    return res.rows[0] || null;
  },

  async getUserByPhone(phone) {
    const cleanPhone = normalizePhone(phone);
    if (!cleanPhone) return null;
    const res = await dbPool.query(
      'SELECT id, email, phone, full_name, role, is_suspended, suspension_reason, created_at, target_examination, account_status, profile_completion_status FROM public.scale_users WHERE phone = $1 AND deleted_at IS NULL',
      [cleanPhone]
    );
    return res.rows[0] || null;
  },

  async deleteAccount(userId) {
    await dbPool.query(
      `UPDATE public.scale_users
       SET deleted_at = now(),
           email = CASE WHEN email IS NOT NULL THEN $1 ELSE NULL END
       WHERE id = $2`,
      [`deleted_${userId.slice(0, 8)}@deleted.scaleseries.com`, userId]
    );
    await this.revokeAllUserSessions(userId, 'ACCOUNT_DELETED');
    return true;
  },

  // ------------------------------------------------------------------
  // ADMIN DASHBOARD METHODS
  // ------------------------------------------------------------------
  async getDashboardOverview() {
    const [studentsRes, paymentsRes, sessionsRes, entitlementsRes] = await Promise.all([
      dbPool.query(`
        SELECT 
          count(*) as total_students,
          count(*) FILTER (WHERE is_suspended = true) as suspended_students,
          count(*) FILTER (WHERE is_suspended = false) as active_students,
          count(*) FILTER (WHERE created_at >= date_trunc('day', now())) as registrations_today,
          count(*) FILTER (WHERE created_at >= date_trunc('month', now())) as registrations_month
        FROM public.scale_users
        WHERE role = 'STUDENT' AND deleted_at IS NULL;
      `),
      dbPool.query(`
        SELECT 
          count(*) FILTER (WHERE status = 'captured') as total_payments,
          coalesce(sum(amount_paise) FILTER (WHERE status = 'captured'), 0) as total_revenue_paise,
          coalesce(sum(amount_paise) FILTER (WHERE status = 'captured' AND created_at >= date_trunc('day', now())), 0) as today_revenue_paise,
          coalesce(sum(amount_paise) FILTER (WHERE status = 'captured' AND created_at >= date_trunc('month', now())), 0) as month_revenue_paise
        FROM public.scale_payments;
      `),
      dbPool.query(`
        SELECT count(*) as active_sessions 
        FROM public.scale_user_sessions 
        WHERE is_active = true;
      `),
      dbPool.query(`
        SELECT count(DISTINCT user_id) as paid_students 
        FROM public.scale_user_entitlements 
        WHERE status = 'active';
      `)
    ]);

    const st = studentsRes.rows[0] || {};
    const pm = paymentsRes.rows[0] || {};
    const se = sessionsRes.rows[0] || {};
    const en = entitlementsRes.rows[0] || {};

    return {
      totalStudents: parseInt(st.total_students || 0, 10),
      newRegistrationsToday: parseInt(st.registrations_today || 0, 10),
      registrationsThisMonth: parseInt(st.registrations_month || 0, 10),
      activeAccounts: parseInt(st.active_students || 0, 10),
      suspendedAccounts: parseInt(st.suspended_students || 0, 10),
      totalSuccessfulPayments: parseInt(pm.total_payments || 0, 10),
      totalRevenueINR: parseFloat(pm.total_revenue_paise || 0) / 100,
      todayRevenueINR: parseFloat(pm.today_revenue_paise || 0) / 100,
      monthlyRevenueINR: parseFloat(pm.month_revenue_paise || 0) / 100,
      activeSessions: parseInt(se.active_sessions || 0, 10),
      paidStudents: parseInt(en.paid_students || 0, 10)
    };
  },

  async getStudents({ search = '', filterStatus = '', filterPaid = '', page = 1, limit = 25 }) {
    const offset = (page - 1) * limit;
    let conditions = ["u.role = 'STUDENT'", "u.deleted_at IS NULL"];
    let params = [];

    if (search) {
      params.push(`%${search}%`);
      conditions.push(`(coalesce(u.phone, '') ILIKE $${params.length} OR coalesce(u.email, '') ILIKE $${params.length} OR u.full_name ILIKE $${params.length} OR u.id::text ILIKE $${params.length})`);
    }
    if (filterStatus === 'ACTIVE') {
      conditions.push("(u.is_suspended = false AND (u.account_status IS NULL OR u.account_status != 'SUSPENDED'))");
    } else if (filterStatus === 'SUSPENDED') {
      conditions.push("(u.is_suspended = true OR u.account_status = 'SUSPENDED')");
    }
    if (filterPaid === 'PAID') {
      conditions.push("e.id IS NOT NULL AND e.status = 'active'");
    } else if (filterPaid === 'FREE') {
      conditions.push("(e.id IS NULL OR e.status != 'active')");
    }

    const whereClause = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';

    const countQuery = `
      SELECT count(DISTINCT u.id) as total
      FROM public.scale_users u
      LEFT JOIN public.scale_user_entitlements e 
        ON u.id = e.user_id AND e.product_code = 'SCALE_NEET_60_MOCKS'
      ${whereClause};
    `;
    const countRes = await dbPool.query(countQuery, params);
    const total = parseInt(countRes.rows[0]?.total || 0, 10);

    params.push(limit);
    const limitParam = `$${params.length}`;
    params.push(offset);
    const offsetParam = `$${params.length}`;

    const dataQuery = `
      SELECT 
        u.id, 
        u.email, 
        u.full_name, 
        u.phone, 
        u.is_suspended, 
        u.account_status,
        u.suspension_reason, 
        u.created_at,
        coalesce(max(s.last_seen_at), u.created_at) as last_login,
        bool_or(s.is_active) as has_active_session,
        count(s.id) FILTER (WHERE s.is_active = true) as active_devices_count,
        (e.id IS NOT NULL AND e.status = 'active') as is_paid,
        e.source_type as entitlement_source
      FROM public.scale_users u
      LEFT JOIN public.scale_user_sessions s ON u.id = s.user_id
      LEFT JOIN public.scale_user_entitlements e 
        ON u.id = e.user_id AND e.product_code = 'SCALE_NEET_60_MOCKS' AND e.status = 'active'
      ${whereClause}
      GROUP BY u.id, e.id, e.status, e.source_type
      ORDER BY u.created_at DESC
      LIMIT ${limitParam} OFFSET ${offsetParam};
    `;
    const dataRes = await dbPool.query(dataQuery, params);

    return {
      students: dataRes.rows,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1
    };
  },

  async getStudentProfileDetail(studentId) {
    const [userRes, sessionsRes, paymentsRes, entitlementsRes, notesRes, suspensionsRes] = await Promise.all([
      dbPool.query('SELECT * FROM public.scale_users WHERE id = $1', [studentId]),
      dbPool.query('SELECT * FROM public.scale_user_sessions WHERE user_id = $1 ORDER BY created_at DESC', [studentId]),
      dbPool.query(`
        SELECT p.*, o.product_code
        FROM public.scale_payments p
        JOIN public.scale_orders o ON p.order_id = o.order_id
        WHERE o.user_id = $1
        ORDER BY p.created_at DESC;
      `, [studentId]),
      dbPool.query('SELECT * FROM public.scale_user_entitlements WHERE user_id = $1', [studentId]),
      dbPool.query('SELECT * FROM public.scale_admin_notes WHERE student_id = $1 ORDER BY created_at DESC', [studentId]),
      dbPool.query('SELECT * FROM public.scale_account_suspensions WHERE user_id = $1 ORDER BY started_at DESC', [studentId])
    ]);

    if (userRes.rows.length === 0) return null;
    return {
      user: userRes.rows[0],
      sessions: sessionsRes.rows,
      payments: paymentsRes.rows,
      entitlements: entitlementsRes.rows,
      notes: notesRes.rows,
      suspensions: suspensionsRes.rows
    };
  },

  async suspendStudent({ studentId, adminId, adminEmail, adminRole, suspensionType = 'TEMPORARY_SUSPENSION', reason, adminNotes = '', expiresAt = null }) {
    await dbPool.query(
      'SELECT public.scale_suspend_student($1, $2, $3, $4, $5, $6, $7, $8)',
      [studentId, adminId, adminEmail, adminRole, suspensionType, reason, adminNotes, expiresAt]
    );
    return true;
  },

  async reactivateStudent({ studentId, adminId, adminEmail, adminRole, reason }) {
    await dbPool.query(
      'SELECT public.scale_reactivate_student($1, $2, $3, $4, $5)',
      [studentId, adminId, adminEmail, adminRole, reason]
    );
    return true;
  },

  async grantComplimentaryAccess({ studentId, adminId, adminEmail, adminRole, productCode = 'SCALE_NEET_60_MOCKS', reason, expiresAt = null }) {
    await dbPool.query(
      'SELECT public.scale_grant_complimentary_access($1, $2, $3, $4, $5, $6, $7)',
      [studentId, adminId, adminEmail, adminRole, productCode, reason, expiresAt]
    );
    return true;
  },

  async revokeAccess({ studentId, adminId, adminEmail, adminRole, productCode = 'SCALE_NEET_60_MOCKS', reason }) {
    await dbPool.query(
      'SELECT public.scale_revoke_access($1, $2, $3, $4, $5, $6)',
      [studentId, adminId, adminEmail, adminRole, productCode, reason]
    );
    return true;
  },

  async addAdminNote({ studentId, adminId, adminEmail, note }) {
    const res = await dbPool.query(
      `INSERT INTO public.scale_admin_notes (student_id, admin_id, admin_email, note)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [studentId, adminId, adminEmail, note]
    );
    return res.rows[0];
  },

  async getPayments({ search = '', status = '', page = 1, limit = 25 }) {
    const offset = (page - 1) * limit;
    let conditions = [];
    let params = [];

    if (status) {
      params.push(status);
      conditions.push(`p.status = $${params.length}`);
    }
    if (search) {
      params.push(`%${search}%`);
      conditions.push(`(p.payment_id ILIKE $${params.length} OR p.order_id ILIKE $${params.length} OR coalesce(u.phone, '') ILIKE $${params.length} OR coalesce(u.email, '') ILIKE $${params.length})`);
    }

    const whereClause = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';

    const countRes = await dbPool.query(`
      SELECT count(*) as total
      FROM public.scale_payments p
      JOIN public.scale_orders o ON p.order_id = o.order_id
      JOIN public.scale_users u ON o.user_id = u.id
      ${whereClause};
    `, params);
    const total = parseInt(countRes.rows[0]?.total || 0, 10);

    params.push(limit);
    const limitParam = `$${params.length}`;
    params.push(offset);
    const offsetParam = `$${params.length}`;

    const dataRes = await dbPool.query(`
      SELECT 
        p.id,
        p.payment_id,
        p.order_id,
        p.amount_paise / 100 as amount_inr,
        coalesce(o.original_amount_paise, o.amount_paise) / 100 as original_amount_inr,
        coalesce(o.discount_amount_paise, 0) / 100 as discount_amount_inr,
        o.promo_code_snapshot,
        o.salesperson_name_snapshot,
        p.currency,
        p.status,
        p.method,
        p.created_at,
        u.phone as student_phone,
        u.email as student_email,
        u.id as student_id
      FROM public.scale_payments p
      JOIN public.scale_orders o ON p.order_id = o.order_id
      JOIN public.scale_users u ON o.user_id = u.id
      ${whereClause}
      ORDER BY p.created_at DESC
      LIMIT ${limitParam} OFFSET ${offsetParam};
    `, params);

    return {
      payments: dataRes.rows,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1
    };
  },

  async getSessions({ page = 1, limit = 25, activeOnly = true }) {
    const offset = (page - 1) * limit;
    const whereClause = activeOnly ? 'WHERE s.is_active = true' : '';
    const countRes = await dbPool.query(`SELECT count(*) as total FROM public.scale_user_sessions s ${whereClause}`);
    const total = parseInt(countRes.rows[0]?.total || 0, 10);

    const dataRes = await dbPool.query(`
      SELECT 
        s.id,
        s.user_id,
        s.device_info,
        s.ip_address,
        s.is_active,
        s.created_at,
        s.last_seen_at,
        s.revoked_at,
        s.revocation_reason,
        u.phone as student_phone,
        u.email as student_email,
        u.full_name as student_name,
        (SELECT count(*) FROM public.scale_user_sessions active_s WHERE active_s.user_id = s.user_id AND active_s.is_active = true) as user_active_devices_count
      FROM public.scale_user_sessions s
      JOIN public.scale_users u ON s.user_id = u.id
      ${whereClause}
      ORDER BY s.is_active DESC, s.created_at DESC
      LIMIT $1 OFFSET $2;
    `, [limit, offset]);

    return {
      sessions: dataRes.rows,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1
    };
  },

  async getAuditLogs({ limit = 50 }) {
    const res = await dbPool.query(
      'SELECT * FROM public.scale_admin_audit_logs ORDER BY created_at DESC LIMIT $1',
      [limit]
    );
    return res.rows;
  },

  async recordAuditLog({ adminId, adminEmail, adminRole, action, targetUserId, targetRecordId, reason, metadata = {}, ipAddress = null }) {
    await dbPool.query(
      `INSERT INTO public.scale_admin_audit_logs 
       (admin_id, admin_email, admin_role, action, target_user_id, target_record_id, reason, metadata, ip_address)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [adminId, adminEmail, adminRole, action, targetUserId, targetRecordId || null, reason || null, JSON.stringify(metadata), ipAddress]
    );
    return true;
  },

  async getAdminNotifications({ limit = 30 }) {
    const res = await dbPool.query(
      'SELECT * FROM public.scale_admin_notifications ORDER BY created_at DESC LIMIT $1',
      [limit]
    );
    return res.rows;
  },

  async logContentAccess({ userId, mockId, sectionType = 'ALL', ipAddress, userAgent, accessGranted, denialReason }) {
    try {
      await dbPool.query(
        `INSERT INTO public.scale_content_access_logs 
         (user_id, mock_id, section_type, ip_address, user_agent, access_granted, denial_reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [userId || null, mockId, sectionType, ipAddress || null, userAgent || null, accessGranted, denialReason || null]
      );
      return true;
    } catch (err) {
      console.error('[Content Access Log Error]:', err.message);
      return false;
    }
  },

  async getContentAccessLogs({ limit = 50, offset = 0, mockId = null, userId = null } = {}) {
    try {
      let whereClause = 'WHERE 1=1';
      const params = [];
      if (mockId) {
        params.push(mockId);
        whereClause += ' AND l.mock_id = $' + params.length;
      }
      if (userId) {
        params.push(userId);
        whereClause += ' AND l.user_id = $' + params.length;
      }
      params.push(limit);
      const limitParam = '$' + params.length;
      params.push(offset);
      const offsetParam = '$' + params.length;

      const logsRes = await dbPool.query(
        `SELECT l.id, l.user_id, l.mock_id, l.section_type, l.ip_address, l.user_agent, l.access_granted, l.denial_reason, l.created_at,
                u.phone, u.email, u.full_name
         FROM public.scale_content_access_logs l
         LEFT JOIN public.scale_users u ON l.user_id = u.id
         ${whereClause}
         ORDER BY l.created_at DESC
         LIMIT ` + limitParam + ` OFFSET ` + offsetParam,
        params
      );

      const countRes = await dbPool.query('SELECT count(*) FROM public.scale_content_access_logs l ' + whereClause, params.slice(0, -2));

      return {
        logs: logsRes.rows,
        total: parseInt(countRes.rows[0].count, 10)
      };
    } catch (err) {
      console.error('[Get Content Access Logs Error]:', err);
      return { logs: [], total: 0 };
    }
  },

  // Generic query pass-through for ad-hoc SQL (profile updates, etc.)
  async query(text, params) {
    return dbPool.query(text, params);
  },

  ...createPromoRepo(dbPool)
};

module.exports = { db };
