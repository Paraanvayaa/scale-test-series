const express = require('express');
const crypto = require('crypto');
const Razorpay = require('razorpay');
const config = require('../config');
const { db } = require('../db/supabase');
const { requireAuth } = require('../middleware/auth');
const { paymentApiLimiter } = require('../middleware/rateLimit');

const router = express.Router();

// Initialize Razorpay SDK instance
const isRazorpayConfigured = Boolean(
  config.razorpay.keyId &&
  config.razorpay.keySecret &&
  config.razorpay.keyId.startsWith('rzp_') &&
  !config.razorpay.keyId.includes('placeholder')
);

let rzpInstance = null;
if (isRazorpayConfigured) {
  rzpInstance = new Razorpay({
    key_id: config.razorpay.keyId,
    key_secret: config.razorpay.keySecret
  });
}

function timingSafeHexEqual(expectedHex, providedHex) {
  if (typeof expectedHex !== 'string' || typeof providedHex !== 'string') {
    return false;
  }
  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  const providedBuf = Buffer.from(providedHex.trim(), 'utf8');
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

// 0. Server-Controlled Product Pricing Configuration
router.get('/product-config', (req, res) => {
  return res.json({
    success: true,
    productCode: config.product.code,
    name: config.product.name,
    standardPriceINR: config.product.pricePaise / 100,
    standardPricePaise: config.product.pricePaise,
    minPayablePaise: config.product.minPayablePaise,
    currency: config.product.currency
  });
});

// 1. Validate Promo Code for Checkout Preview (Never exposes salesperson or creates codes)
router.post('/validate-promo', paymentApiLimiter, requireAuth, async (req, res) => {
  const rawCode = req.body?.promoCode ?? req.body?.code;

  if (Array.isArray(req.body?.promoCodes) && req.body.promoCodes.length > 1) {
    return res.status(400).json({
      valid: false,
      error: 'STACKING_PROHIBITED',
      message: 'Only one promo code can be applied per order.'
    });
  }

  if (!rawCode || typeof rawCode !== 'string' || !rawCode.trim()) {
    return res.status(400).json({
      valid: false,
      error: 'PROMO_REQUIRED',
      message: 'Please enter a promo code.'
    });
  }

  try {
    const result = await db.validatePromoForCheckout({
      code: rawCode,
      productCode: config.product.code
    });

    if (!result.valid) {
      return res.status(400).json({
        valid: false,
        error: 'PROMO_INVALID',
        message: 'This promo code is invalid or unavailable. Please check the code and try again.'
      });
    }

    return res.json({
      valid: true,
      promoCode: result.pricing.code,
      discountINR: result.pricing.discountINR,
      discountPaise: result.pricing.discountPaise,
      originalPriceINR: result.pricing.originalINR,
      originalPricePaise: result.pricing.originalPaise,
      finalPriceINR: result.pricing.finalINR,
      finalPricePaise: result.pricing.finalPaise,
      message: `₹${result.pricing.discountINR} discount applied successfully.`
    });
  } catch (error) {
    console.error('[Validate Promo Error]:', error);
    return res.status(500).json({
      valid: false,
      error: 'SERVER_ERROR',
      message: 'Could not validate promo code.'
    });
  }
});

// 2. Create Razorpay Order (Mandatory Authentication + Backend-Calculated Price + Optional Promo)
router.post('/create-order', paymentApiLimiter, requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;

    // Check if user already purchased
    const alreadyPurchased = await db.hasActiveEntitlement(userId, config.product.code);
    if (alreadyPurchased) {
      return res.status(200).json({
        alreadyPurchased: true,
        hasAccess: true,
        message: 'You already have active lifetime access to all 60 mock examinations.'
      });
    }

    if (Array.isArray(req.body?.promoCodes) && req.body.promoCodes.length > 1) {
      return res.status(400).json({
        error: 'STACKING_PROHIBITED',
        message: 'Only one promo code can be applied per order.'
      });
    }

    if (config.nodeEnv === 'production' && !rzpInstance) {
      return res.status(503).json({
        error: 'PAYMENT_GATEWAY_NOT_CONFIGURED',
        message: 'Payment gateway credentials are not configured on the server.'
      });
    }

    const rawPromoCode = req.body?.promoCode || req.body?.code || null;
    const currency = config.product.currency;

    const txResult = await db.reservePromoOrderTransaction({
      userId,
      rawPromoCode,
      productCode: config.product.code,
      currency,
      createExternalOrderFn: async ({ amountPaise, promoCodeSnapshot }) => {
        if (rzpInstance) {
          const order = await rzpInstance.orders.create({
            amount: amountPaise,
            currency,
            receipt: `rcpt_${userId.slice(0, 8)}_${Date.now()}`,
            notes: {
              userId,
              productCode: config.product.code,
              promoCode: promoCodeSnapshot || 'NONE'
            }
          });
          return order.id;
        }
        return `order_test_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      }
    });

    return res.status(201).json({
      success: true,
      orderId: txResult.order.order_id,
      amount: txResult.finalAmountPaise,
      originalAmount: txResult.originalAmountPaise,
      discountAmount: txResult.discountAmountPaise,
      promoApplied: txResult.promoCode,
      currency,
      keyId: config.razorpay.keyId,
      product: {
        code: config.product.code,
        name: config.product.name,
        priceINR: txResult.finalAmountPaise / 100,
        standardPriceINR: txResult.originalAmountPaise / 100,
        discountINR: txResult.discountAmountPaise / 100
      }
    });
  } catch (error) {
    if (error.code === 'PROMO_INVALID') {
      return res.status(400).json({
        error: 'PROMO_INVALID',
        message: error.message
      });
    }
    console.error('[Create Order Error]:', error);
    return res.status(500).json({ error: 'ORDER_CREATION_FAILED', message: error.message || 'Could not create payment order.' });
  }
});

// 2b. Mark Abandoned / Failed Unpaid Order (Releases Pending Promo Reservation)
router.post('/cancel-order', paymentApiLimiter, requireAuth, async (req, res) => {
  const { orderId, status } = req.body || {};
  if (!orderId || typeof orderId !== 'string') {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'orderId is required.' });
  }
  try {
    await db.markOrderFailedOrExpired({
      orderId,
      userId: req.user.id,
      reasonStatus: status === 'expired' ? 'expired' : 'failed'
    });
    return res.json({ success: true });
  } catch (error) {
    console.error('[Cancel Order Error]:', error);
    return res.status(500).json({ error: 'SERVER_ERROR', message: 'Could not update order status.' });
  }
});

// 3. Server-Side Payment Verification (Mandatory HMAC SHA-256 Signature & Amount Check)
router.post('/verify', paymentApiLimiter, requireAuth, async (req, res) => {
  const { orderId, paymentId, signature, amount, currency } = req.body;

  if (!orderId || !paymentId || !signature || typeof signature !== 'string') {
    return res.status(400).json({
      error: 'INVALID_PAYMENT_DATA',
      message: 'orderId, paymentId, and signature are required.'
    });
  }

  if (!config.razorpay.keySecret) {
    return res.status(503).json({
      error: 'PAYMENT_GATEWAY_NOT_CONFIGURED',
      message: 'Payment verification secret is not configured.'
    });
  }

  try {
    const order = await db.getOrderByOrderId(orderId);
    if (!order) {
      return res.status(404).json({ error: 'ORDER_NOT_FOUND', message: 'Order not found.' });
    }

    // Ensure order belongs to this authenticated user
    if (order.user_id !== req.user.id) {
      return res.status(403).json({ error: 'FORBIDDEN', message: 'Payment does not belong to this user.' });
    }

    // Mandatory cryptographic HMAC SHA-256 signature verification
    const expectedSignature = crypto
      .createHmac('sha256', config.razorpay.keySecret)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    if (!timingSafeHexEqual(expectedSignature, signature)) {
      return res.status(400).json({ error: 'INVALID_SIGNATURE', message: 'Payment verification failed: signature mismatch.' });
    }

    // Reject client amount/currency mismatches if provided
    if (amount !== undefined && amount !== null && Number(amount) !== Number(order.amount_paise)) {
      return res.status(400).json({ error: 'AMOUNT_MISMATCH', message: 'Paid amount does not match order amount.' });
    }
    if (currency && String(currency).toUpperCase() !== String(order.currency).toUpperCase()) {
      return res.status(400).json({ error: 'CURRENCY_MISMATCH', message: 'Payment currency mismatch.' });
    }

    // Idempotently activate entitlement & finalize promo redemption in DB
    await db.activateEntitlementIdempotent({
      userId: req.user.id,
      orderId,
      paymentId,
      amountPaise: order.amount_paise,
      currency: order.currency,
      method: req.body.method || 'unknown',
      signature,
      rawPayload: req.body
    });

    return res.json({
      success: true,
      entitlement: 'active',
      message: 'Payment verified successfully! All 60 mock examinations are unlocked.'
    });
  } catch (error) {
    console.error('[Verify Payment Error]:', error);
    return res.status(500).json({ error: 'PAYMENT_VERIFICATION_FAILED', message: error.message });
  }
});

// 4. Razorpay Signed Webhook (Handles Browser Closes, Failures & Refunds Idempotently)
router.post('/webhook', express.raw({ type: '*/*' }), async (req, res) => {
  const webhookSignature = req.headers['x-razorpay-signature'];
  const rawBody = req.body instanceof Buffer ? req.body.toString('utf8') : JSON.stringify(req.body);

  if (!config.razorpay.webhookSecret) {
    return res.status(503).json({ error: 'WEBHOOK_NOT_CONFIGURED' });
  }

  if (!webhookSignature || typeof webhookSignature !== 'string') {
    return res.status(400).json({ error: 'MISSING_SIGNATURE' });
  }

  const expected = crypto
    .createHmac('sha256', config.razorpay.webhookSecret)
    .update(rawBody)
    .digest('hex');

  if (!timingSafeHexEqual(expected, webhookSignature)) {
    return res.status(400).json({ error: 'INVALID_WEBHOOK_SIGNATURE' });
  }

  try {
    let payload;
    if (Buffer.isBuffer(req.body)) {
      payload = JSON.parse(req.body.toString('utf8'));
    } else if (typeof req.body === 'string') {
      payload = JSON.parse(req.body);
    } else {
      payload = req.body;
    }

    const event = payload.event;

    if (event === 'payment.captured' || event === 'order.paid') {
      const paymentEntity = payload.payload?.payment?.entity || {};
      const orderId = paymentEntity.order_id || payload.payload?.order?.entity?.id;
      const paymentId = paymentEntity.id;
      const amount = paymentEntity.amount;
      const currency = paymentEntity.currency;

      if (orderId && paymentId) {
        const order = await db.getOrderByOrderId(orderId);
        if (order) {
          if (amount !== undefined && Number(amount) !== Number(order.amount_paise)) {
            console.warn(`[Webhook] Amount mismatch for order ${orderId}: expected ${order.amount_paise}, got ${amount}`);
            return res.status(400).json({ error: 'AMOUNT_MISMATCH' });
          }
          if (currency && String(currency).toUpperCase() !== String(order.currency).toUpperCase()) {
            console.warn(`[Webhook] Currency mismatch for order ${orderId}: expected ${order.currency}, got ${currency}`);
            return res.status(400).json({ error: 'CURRENCY_MISMATCH' });
          }

          await db.activateEntitlementIdempotent({
            userId: order.user_id,
            orderId,
            paymentId,
            amountPaise: order.amount_paise,
            currency: order.currency,
            method: paymentEntity.method || 'webhook',
            signature: webhookSignature,
            rawPayload: payload
          });
          console.log(`[Webhook] Successfully reconciled and activated entitlement for user ${order.user_id} on order ${orderId}`);
        }
      }
    } else if (event === 'payment.failed') {
      const paymentEntity = payload.payload?.payment?.entity || {};
      const orderId = paymentEntity.order_id;
      if (orderId) {
        const order = await db.getOrderByOrderId(orderId);
        if (order) {
          await db.markOrderFailedOrExpired({ orderId, userId: order.user_id, reasonStatus: 'failed' });
        }
      }
    } else if (event === 'refund.processed' || event === 'payment.refunded') {
      const refundEntity = payload.payload?.refund?.entity || {};
      const paymentEntity = payload.payload?.payment?.entity || {};
      const paymentId = refundEntity.payment_id || paymentEntity.id || null;
      const orderId = paymentEntity.order_id || refundEntity.notes?.order_id || null;
      if (orderId || paymentId) {
        await db.handlePaymentRefund({ orderId, paymentId });
        console.log(`[Webhook] Recorded refund reconciliation for order ${orderId || paymentId}`);
      }
    }

    return res.status(200).json({ status: 'ok' });
  } catch (error) {
    console.error('[Webhook Error]:', error);
    return res.status(500).json({ error: 'WEBHOOK_PROCESSING_FAILED' });
  }
});

module.exports = router;
