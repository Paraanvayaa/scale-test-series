const express = require('express');
const crypto = require('crypto');
const config = require('../config');
const { db } = require('../db/supabase');
const { requireAdmin } = require('../middleware/adminAuth');
const { normalizePromoCode, extractTrailingDiscount } = require('../utils/promo');

const router = express.Router();

// All routes in this router strictly require authenticated Administrator privileges
router.use(requireAdmin);

function parseOptionalInt(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = parseInt(val, 10);
  return Number.isFinite(n) ? n : NaN;
}

function parseOptionalDate(val) {
  if (!val) return null;
  const raw = String(val).trim();
  const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(raw)
    ? `${raw}+05:30`
    : raw;
  const d = new Date(normalized);
  return isNaN(d.getTime()) ? 'INVALID_DATE' : d.toISOString();
}

// ====================================================================
// SALESPERSON MANAGEMENT
// ====================================================================

router.get('/salespersons', async (req, res) => {
  try {
    const salespersons = await db.getSalespersons();
    return res.json({ success: true, salespersons });
  } catch (error) {
    console.error('[Get Salespersons Error]:', error);
    return res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to load salespersons.' });
  }
});

router.post('/salespersons', async (req, res) => {
  const { name, referenceCode, email, phone, status = 'active' } = req.body || {};
  if (!name || !name.trim() || !referenceCode || !referenceCode.trim()) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'Salesperson name and reference code are required.' });
  }
  if (!['active', 'inactive'].includes(status)) {
    return res.status(400).json({ error: 'INVALID_STATUS', message: 'Status must be active or inactive.' });
  }

  try {
    const salesperson = await db.createSalesperson({
      name,
      referenceCode,
      email,
      phone,
      status,
      adminId: req.admin.id
    });

    await db.recordAuditLog({
      adminId: req.admin.id,
      adminEmail: req.admin.email,
      adminRole: req.admin.role,
      action: 'SALESPERSON_CREATED',
      targetRecordId: salesperson.id,
      reason: `Created salesperson ${salesperson.name} (${salesperson.reference_code})`,
      ipAddress: req.ip || null
    });

    return res.status(201).json({ success: true, salesperson });
  } catch (error) {
    if (error.code === 'DUPLICATE_REFERENCE') {
      return res.status(409).json({ error: error.code, message: error.message });
    }
    console.error('[Create Salesperson Error]:', error);
    return res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to create salesperson.' });
  }
});

router.put('/salespersons/:id', async (req, res) => {
  const { name, referenceCode, email, phone, status } = req.body || {};
  if (status !== undefined && !['active', 'inactive'].includes(status)) {
    return res.status(400).json({ error: 'INVALID_STATUS', message: 'Status must be active or inactive.' });
  }
  if (name !== undefined && !String(name).trim()) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'Salesperson name cannot be empty.' });
  }

  try {
    const updated = await db.updateSalesperson({
      id: req.params.id,
      name,
      referenceCode,
      email,
      phone,
      status
    });
    if (!updated) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Salesperson not found.' });
    }

    await db.recordAuditLog({
      adminId: req.admin.id,
      adminEmail: req.admin.email,
      adminRole: req.admin.role,
      action: 'SALESPERSON_UPDATED',
      targetRecordId: updated.id,
      reason: `Updated salesperson ${updated.name} (status: ${updated.status})`,
      ipAddress: req.ip || null
    });

    return res.json({ success: true, salesperson: updated });
  } catch (error) {
    if (error.code === 'DUPLICATE_REFERENCE') {
      return res.status(409).json({ error: error.code, message: error.message });
    }
    console.error('[Update Salesperson Error]:', error);
    return res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to update salesperson.' });
  }
});

async function setSalespersonStatus(req, res, targetStatus) {
  try {
    const updated = await db.updateSalesperson({ id: req.params.id, status: targetStatus });
    if (!updated) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Salesperson not found.' });
    }
    await db.recordAuditLog({
      adminId: req.admin.id,
      adminEmail: req.admin.email,
      adminRole: req.admin.role,
      action: targetStatus === 'active' ? 'SALESPERSON_ACTIVATED' : 'SALESPERSON_DEACTIVATED',
      targetRecordId: updated.id,
      reason: `Salesperson ${updated.name} set to ${targetStatus}`,
      ipAddress: req.ip || null
    });
    return res.json({ success: true, salesperson: updated });
  } catch (error) {
    console.error('[Salesperson Status Error]:', error);
    return res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to update salesperson status.' });
  }
}

router.post('/salespersons/:id/activate', (req, res) => setSalespersonStatus(req, res, 'active'));
router.post('/salespersons/:id/deactivate', (req, res) => setSalespersonStatus(req, res, 'inactive'));

// ====================================================================
// PROMO CODES MANAGEMENT (ADMIN-ONLY REGISTRY)
// ====================================================================

router.get('/promo-codes', async (req, res) => {
  try {
    const { search = '', salespersonId = '', status = '', page = 1, limit = 50 } = req.query;
    const result = await db.getPromoCodes({
      search,
      salespersonId,
      status,
      page: parseInt(page, 10) || 1,
      limit: parseInt(limit, 10) || 50
    });
    return res.json({
      success: true,
      standardPriceINR: config.product.pricePaise / 100,
      ...result
    });
  } catch (error) {
    console.error('[Get Promo Codes Error]:', error);
    return res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to fetch promo codes.' });
  }
});

router.post('/promo-codes', async (req, res) => {
  const { code, salespersonId, maxRedemptions, validFrom, expiresAt, status = 'active' } = req.body || {};
  const normalizedCode = normalizePromoCode(code);

  const extracted = extractTrailingDiscount(
    normalizedCode,
    config.product.pricePaise,
    config.product.minPayablePaise
  );
  if (!extracted.ok) {
    return res.status(400).json({ error: extracted.error, message: extracted.message });
  }

  if (!salespersonId) {
    return res.status(400).json({ error: 'SALESPERSON_REQUIRED', message: 'An active salesperson must be assigned.' });
  }
  if (!['active', 'inactive'].includes(status)) {
    return res.status(400).json({ error: 'INVALID_STATUS', message: 'Status must be active or inactive.' });
  }

  const parsedMax = parseOptionalInt(maxRedemptions);
  if (Number.isNaN(parsedMax) || (parsedMax !== null && parsedMax <= 0)) {
    return res.status(400).json({ error: 'INVALID_MAX_REDEMPTIONS', message: 'Maximum redemptions must be a positive integer.' });
  }

  const parsedValidFrom = parseOptionalDate(validFrom);
  const parsedExpiresAt = parseOptionalDate(expiresAt);
  if (parsedValidFrom === 'INVALID_DATE' || parsedExpiresAt === 'INVALID_DATE') {
    return res.status(400).json({ error: 'INVALID_DATE', message: 'Invalid start or expiry date format.' });
  }
  if (parsedValidFrom && parsedExpiresAt && new Date(parsedValidFrom) >= new Date(parsedExpiresAt)) {
    return res.status(400).json({ error: 'INVALID_DATE_RANGE', message: 'Expiry date must be later than start date.' });
  }

  try {
    const sp = await db.getSalespersonById(salespersonId);
    if (!sp) {
      return res.status(404).json({ error: 'SALESPERSON_NOT_FOUND', message: 'Assigned salesperson does not exist.' });
    }
    if (sp.status !== 'active') {
      return res.status(400).json({ error: 'SALESPERSON_INACTIVE', message: 'Only active salespersons can be assigned new promo codes.' });
    }

    const promoCode = await db.createPromoCode({
      code: extracted.code,
      salespersonId,
      productCode: config.product.code,
      discountValuePaise: extracted.discountPaise,
      maxRedemptions: parsedMax,
      validFrom: parsedValidFrom,
      expiresAt: parsedExpiresAt,
      status,
      adminId: req.admin.id
    });

    await db.recordAuditLog({
      adminId: req.admin.id,
      adminEmail: req.admin.email,
      adminRole: req.admin.role,
      action: 'PROMO_CODE_CREATED',
      targetRecordId: promoCode.id,
      reason: `Registered promo code ${promoCode.code} (₹${extracted.discountINR} off) for ${sp.name}`,
      metadata: {
        code: promoCode.code,
        discountINR: extracted.discountINR,
        salespersonId: sp.id
      },
      ipAddress: req.ip || null
    });

    return res.status(201).json({
      success: true,
      promoCode: {
        ...promoCode,
        discount_inr: extracted.discountINR,
        original_price_inr: extracted.originalINR,
        final_price_inr: extracted.finalINR
      }
    });
  } catch (error) {
    if (error.code === 'DUPLICATE_PROMO_CODE') {
      return res.status(409).json({ error: error.code, message: error.message });
    }
    console.error('[Create Promo Code Error]:', error);
    return res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to create promo code.' });
  }
});

// Admin-Only Promo Code Generator (Persists generated code in DB immediately)
router.post('/promo-codes/generate', async (req, res) => {
  const { prefix = '', discountINR, salespersonId, maxRedemptions, validFrom, expiresAt, status = 'active' } = req.body || {};

  const parsedDiscount = parseInt(discountINR, 10);
  if (!Number.isSafeInteger(parsedDiscount) || parsedDiscount <= 0) {
    return res.status(400).json({ error: 'INVALID_DISCOUNT_AMOUNT', message: 'discountINR must be a positive integer.' });
  }
  if (!salespersonId) {
    return res.status(400).json({ error: 'SALESPERSON_REQUIRED', message: 'An active salesperson must be assigned.' });
  }
  if (!['active', 'inactive'].includes(status)) {
    return res.status(400).json({ error: 'INVALID_STATUS', message: 'Status must be active or inactive.' });
  }

  const parsedMax = parseOptionalInt(maxRedemptions);
  if (Number.isNaN(parsedMax) || (parsedMax !== null && parsedMax <= 0)) {
    return res.status(400).json({ error: 'INVALID_MAX_REDEMPTIONS', message: 'Maximum redemptions must be a positive integer.' });
  }

  const parsedValidFrom = parseOptionalDate(validFrom);
  const parsedExpiresAt = parseOptionalDate(expiresAt);
  if (parsedValidFrom === 'INVALID_DATE' || parsedExpiresAt === 'INVALID_DATE') {
    return res.status(400).json({ error: 'INVALID_DATE', message: 'Invalid start or expiry date format.' });
  }

  try {
    const sp = await db.getSalespersonById(salespersonId);
    if (!sp) {
      return res.status(404).json({ error: 'SALESPERSON_NOT_FOUND', message: 'Assigned salesperson does not exist.' });
    }
    if (sp.status !== 'active') {
      return res.status(400).json({ error: 'SALESPERSON_INACTIVE', message: 'Only active salespersons can be assigned generated promo codes.' });
    }

    let basePrefix = normalizePromoCode(prefix).replace(/[^A-Z]/g, '');
    if (!basePrefix) {
      basePrefix = normalizePromoCode(sp.reference_code || sp.name).replace(/[^A-Z]/g, '').slice(0, 6) || 'SCALE';
    }

    // Generate unique uppercase code ending with discountINR (e.g. RAHULA3F500)
    const randSuffix = crypto.randomBytes(2).toString('hex').toUpperCase().replace(/[0-9]/g, c => String.fromCharCode(65 + parseInt(c, 10)));
    const candidateCode = `${basePrefix}${randSuffix}${parsedDiscount}`;

    const extracted = extractTrailingDiscount(
      candidateCode,
      config.product.pricePaise,
      config.product.minPayablePaise
    );
    if (!extracted.ok) {
      return res.status(400).json({ error: extracted.error, message: extracted.message });
    }

    const promoCode = await db.createPromoCode({
      code: extracted.code,
      salespersonId,
      productCode: config.product.code,
      discountValuePaise: extracted.discountPaise,
      maxRedemptions: parsedMax,
      validFrom: parsedValidFrom,
      expiresAt: parsedExpiresAt,
      status,
      adminId: req.admin.id
    });

    await db.recordAuditLog({
      adminId: req.admin.id,
      adminEmail: req.admin.email,
      adminRole: req.admin.role,
      action: 'PROMO_CODE_GENERATED',
      targetRecordId: promoCode.id,
      reason: `Generated & registered promo code ${promoCode.code} (₹${extracted.discountINR} off) for ${sp.name}`,
      metadata: {
        code: promoCode.code,
        discountINR: extracted.discountINR,
        salespersonId: sp.id
      },
      ipAddress: req.ip || null
    });

    return res.status(201).json({
      success: true,
      promoCode: {
        ...promoCode,
        discount_inr: extracted.discountINR,
        original_price_inr: extracted.originalINR,
        final_price_inr: extracted.finalINR
      }
    });
  } catch (error) {
    if (error.code === 'DUPLICATE_PROMO_CODE') {
      return res.status(409).json({ error: error.code, message: error.message });
    }
    console.error('[Generate Promo Code Error]:', error);
    return res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to generate promo code.' });
  }
});

router.put('/promo-codes/:id', async (req, res) => {
  const { salespersonId, maxRedemptions, validFrom, expiresAt, status } = req.body || {};

  if (status !== undefined && !['active', 'inactive'].includes(status)) {
    return res.status(400).json({ error: 'INVALID_STATUS', message: 'Status must be active or inactive.' });
  }

  const parsedMax = maxRedemptions === undefined ? undefined : parseOptionalInt(maxRedemptions);
  if (parsedMax !== undefined && (Number.isNaN(parsedMax) || (parsedMax !== null && parsedMax <= 0))) {
    return res.status(400).json({ error: 'INVALID_MAX_REDEMPTIONS', message: 'Maximum redemptions must be a positive integer or blank.' });
  }

  const parsedValidFrom = validFrom === undefined ? undefined : parseOptionalDate(validFrom);
  const parsedExpiresAt = expiresAt === undefined ? undefined : parseOptionalDate(expiresAt);
  if (parsedValidFrom === 'INVALID_DATE' || parsedExpiresAt === 'INVALID_DATE') {
    return res.status(400).json({ error: 'INVALID_DATE', message: 'Invalid start or expiry date format.' });
  }

  try {
    if (salespersonId !== undefined) {
      const sp = await db.getSalespersonById(salespersonId);
      if (!sp) {
        return res.status(404).json({ error: 'SALESPERSON_NOT_FOUND', message: 'Assigned salesperson does not exist.' });
      }
      if (sp.status !== 'active') {
        return res.status(400).json({ error: 'SALESPERSON_INACTIVE', message: 'Assigned salesperson is inactive.' });
      }
    }

    const updated = await db.updatePromoCode({
      id: req.params.id,
      salespersonId,
      maxRedemptions: parsedMax,
      validFrom: parsedValidFrom,
      expiresAt: parsedExpiresAt,
      status
    });
    if (!updated) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Promo code not found.' });
    }

    await db.recordAuditLog({
      adminId: req.admin.id,
      adminEmail: req.admin.email,
      adminRole: req.admin.role,
      action: 'PROMO_CODE_UPDATED',
      targetRecordId: updated.id,
      reason: `Updated settings for promo code ${updated.code}`,
      ipAddress: req.ip || null
    });

    return res.json({ success: true, promoCode: updated });
  } catch (error) {
    console.error('[Update Promo Code Error]:', error);
    return res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to update promo code.' });
  }
});

async function setPromoStatus(req, res, targetStatus) {
  try {
    const updated = await db.updatePromoCode({ id: req.params.id, status: targetStatus });
    if (!updated) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Promo code not found.' });
    }
    await db.recordAuditLog({
      adminId: req.admin.id,
      adminEmail: req.admin.email,
      adminRole: req.admin.role,
      action: targetStatus === 'active' ? 'PROMO_CODE_ACTIVATED' : 'PROMO_CODE_DEACTIVATED',
      targetRecordId: updated.id,
      reason: `Promo code ${updated.code} set to ${targetStatus}`,
      ipAddress: req.ip || null
    });
    return res.json({ success: true, promoCode: updated });
  } catch (error) {
    console.error('[Promo Code Status Error]:', error);
    return res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to update promo code status.' });
  }
}

router.post('/promo-codes/:id/activate', (req, res) => setPromoStatus(req, res, 'active'));
router.post('/promo-codes/:id/deactivate', (req, res) => setPromoStatus(req, res, 'inactive'));

router.delete('/promo-codes/:id', async (req, res) => {
  try {
    const deleted = await db.softDeletePromoCode({ id: req.params.id });
    if (!deleted) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Promo code not found or already deleted.' });
    }

    await db.recordAuditLog({
      adminId: req.admin.id,
      adminEmail: req.admin.email,
      adminRole: req.admin.role,
      action: 'PROMO_CODE_DELETED',
      targetRecordId: deleted.id,
      reason: `Deleted/archived promo code ${deleted.code}; historical snapshots preserved`,
      ipAddress: req.ip || null
    });

    return res.json({
      success: true,
      message: `Promo code ${deleted.code} has been deleted and disabled for future checkouts.`
    });
  } catch (error) {
    console.error('[Delete Promo Code Error]:', error);
    return res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to delete promo code.' });
  }
});

router.get('/promo-codes/:id/redemptions', async (req, res) => {
  try {
    const redemptions = await db.getPromoRedemptions({
      promoCodeId: req.params.id,
      limit: parseInt(req.query.limit || 50, 10)
    });
    return res.json({ success: true, redemptions });
  } catch (error) {
    console.error('[Get Promo Redemptions Error]:', error);
    return res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to fetch redemption history.' });
  }
});

// ====================================================================
// SALES OVERVIEW, REPORTS & CSV EXPORT
// ====================================================================

router.get('/sales/overview', async (req, res) => {
  try {
    const overview = await db.getSalesOverview();
    return res.json({ success: true, overview });
  } catch (error) {
    console.error('[Sales Overview Error]:', error);
    return res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to fetch sales overview.' });
  }
});

router.get('/sales/reports', async (req, res) => {
  try {
    const { startDate = '', endDate = '', salespersonId = '', promoCodeId = '', status = '', page = 1, limit = 50 } = req.query;
    const reports = await db.getSalesReports({
      startDate,
      endDate,
      salespersonId,
      promoCodeId,
      status,
      page: parseInt(page, 10) || 1,
      limit: parseInt(limit, 10) || 50
    });
    return res.json({ success: true, ...reports });
  } catch (error) {
    console.error('[Sales Reports Error]:', error);
    return res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to load sales reports.' });
  }
});

router.get('/sales/reports/export', async (req, res) => {
  try {
    const { startDate = '', endDate = '', salespersonId = '', promoCodeId = '', status = '' } = req.query;
    const reports = await db.getSalesReports({
      startDate,
      endDate,
      salespersonId,
      promoCodeId,
      status,
      page: 1,
      limit: 5000
    });

    let csv = 'Order ID,Payment ID,Student Mobile / Email,Student Name,Promo Code,Salesperson,Original INR,Discount INR,Final Paid INR,Status,Verified At\n';
    reports.purchases.forEach(p => {
      const contact = (p.student_phone || p.student_email || '').replace(/"/g, '""');
      const sName = (p.student_name || '').replace(/"/g, '""');
      const spName = (p.salesperson_name_snapshot || 'Direct').replace(/"/g, '""');
      csv += `"${p.order_id}","${p.payment_id}","${contact}","${sName}","${p.promo_code_snapshot || 'STANDARD'}","${spName}","${p.original_amount_inr}","${p.discount_amount_inr}","${p.final_amount_inr}","${p.payment_status}","${p.verified_at || p.created_at}"\n`;
    });

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="scale_sales_attribution_report.csv"');
    return res.send(csv);
  } catch (error) {
    console.error('[Export Sales CSV Error]:', error);
    return res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to export sales report.' });
  }
});

module.exports = router;

