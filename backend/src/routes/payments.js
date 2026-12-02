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

// 1. Create Razorpay Order (Mandatory Authentication + Server-Side Price)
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

    if (config.nodeEnv === 'production' && !rzpInstance) {
      return res.status(503).json({
        error: 'PAYMENT_GATEWAY_NOT_CONFIGURED',
        message: 'Payment gateway credentials are not configured on the server.'
      });
    }

    // Amount strictly from backend trusted configuration
    const amountPaise = config.product.pricePaise; // 99900 paise = ₹999
    const currency = config.product.currency;

    let orderId;
    if (rzpInstance) {
      const order = await rzpInstance.orders.create({
        amount: amountPaise,
        currency,
        receipt: `rcpt_${userId.slice(0, 8)}_${Date.now()}`,
        notes: {
          userId,
          productCode: config.product.code
        }
      });
      orderId = order.id;
    } else {
      // Deterministic order ID generation for local development / non-production tests
      orderId = `order_test_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    }

    // Persist order in DB tied to authenticated user
    await db.createOrder({
      userId,
      orderId,
      amountPaise,
      currency,
      productCode: config.product.code
    });

    return res.status(201).json({
      success: true,
      orderId,
      amount: amountPaise,
      currency,
      keyId: config.razorpay.keyId,
      product: {
        code: config.product.code,
        name: config.product.name,
        priceINR: amountPaise / 100
      }
    });
  } catch (error) {
    console.error('[Create Order Error]:', error);
    return res.status(500).json({ error: 'ORDER_CREATION_FAILED', message: error.message || 'Could not create payment order.' });
  }
});

// 2. Server-Side Payment Verification (Mandatory HMAC SHA-256 Signature)
router.post('/verify', paymentApiLimiter, requireAuth, async (req, res) => {
  const { orderId, paymentId, signature } = req.body;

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

    // Idempotently activate entitlement in DB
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

// 3. Razorpay Signed Webhook (Handles Browser Closes & Disconnections Idempotently)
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
          // Idempotent entitlement activation
          await db.activateEntitlementIdempotent({
            userId: order.user_id,
            orderId,
            paymentId,
            amountPaise: amount || order.amount_paise,
            currency: currency || order.currency,
            method: paymentEntity.method || 'webhook',
            signature: webhookSignature,
            rawPayload: payload
          });
          console.log(`[Webhook] Successfully reconciled and activated entitlement for user ${order.user_id} on order ${orderId}`);
        }
      }
    }

    return res.status(200).json({ status: 'ok' });
  } catch (error) {
    console.error('[Webhook Error]:', error);
    return res.status(500).json({ error: 'WEBHOOK_PROCESSING_FAILED' });
  }
});

module.exports = router;
