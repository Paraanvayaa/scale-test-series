const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const app = require('../src/app');
const config = require('../src/config');
const { db } = require('../src/db/supabase');
const { extractTrailingDiscount, normalizePromoCode } = require('../src/utils/promo');

let server;
let baseUrl;
let testAdminId = null;
const testAdminEmail = `promo_admin_${Date.now()}@scaletest.test`;
const testAdminPassword = crypto.randomBytes(16).toString('hex');

const createdUserIds = [];
const createdSalespersonIds = [];
const createdPromoIds = [];
const createdOrderIds = [];

async function request(path, options = {}) {
  const url = `${baseUrl}${path}`;
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  const fetchOptions = {
    method: options.method || 'GET',
    headers
  };
  if (options.body !== undefined) {
    fetchOptions.body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
  }
  const res = await fetch(url, fetchOptions);
  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json() : await res.text();
  const rawSetCookie = res.headers.get('set-cookie');
  let sessionCookie = null;
  if (rawSetCookie) {
    const match = rawSetCookie.match(/app_session=([^;]+)/);
    if (match) sessionCookie = match[1];
  }
  return { status: res.status, headers: res.headers, data, sessionCookie };
}

before(async () => {
  const adminUser = await db.registerUser({
    email: testAdminEmail,
    password: testAdminPassword,
    fullName: 'Promo Test Super Admin',
    role: 'SUPER_ADMIN'
  });
  testAdminId = adminUser.id;
  createdUserIds.push(testAdminId);

  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://localhost:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  if (createdOrderIds.length > 0) {
    await db.query('DELETE FROM public.scale_promo_redemptions WHERE order_id = ANY($1::text[])', [createdOrderIds]).catch(() => {});
    await db.query('DELETE FROM public.scale_payments WHERE order_id = ANY($1::text[])', [createdOrderIds]).catch(() => {});
    await db.query('DELETE FROM public.scale_user_entitlements WHERE granted_via_order_id = ANY($1::text[])', [createdOrderIds]).catch(() => {});
    await db.query('DELETE FROM public.scale_orders WHERE order_id = ANY($1::text[])', [createdOrderIds]).catch(() => {});
  }
  if (createdPromoIds.length > 0) {
    await db.query('DELETE FROM public.scale_promo_redemptions WHERE promo_code_id = ANY($1::uuid[])', [createdPromoIds]).catch(() => {});
    await db.query('DELETE FROM public.scale_promo_codes WHERE id = ANY($1::uuid[])', [createdPromoIds]).catch(() => {});
  }
  if (createdSalespersonIds.length > 0) {
    await db.query('DELETE FROM public.scale_salespersons WHERE id = ANY($1::uuid[])', [createdSalespersonIds]).catch(() => {});
  }
  if (createdUserIds.length > 0) {
    await db.query('DELETE FROM public.scale_admin_audit_logs WHERE admin_id = ANY($1::uuid[]) OR target_user_id::text = ANY($2::text[])', [createdUserIds, createdUserIds.map(String)]).catch(() => {});
    await db.query('DELETE FROM public.scale_user_entitlements WHERE user_id = ANY($1::uuid[])', [createdUserIds]).catch(() => {});
    await db.query('DELETE FROM public.scale_payments WHERE order_id IN (SELECT order_id FROM public.scale_orders WHERE user_id = ANY($1::uuid[]))', [createdUserIds]).catch(() => {});
    await db.query('DELETE FROM public.scale_orders WHERE user_id = ANY($1::uuid[])', [createdUserIds]).catch(() => {});
    await db.query('DELETE FROM public.scale_user_sessions WHERE user_id = ANY($1::uuid[])', [createdUserIds]).catch(() => {});
    await db.query('DELETE FROM public.scale_users WHERE id = ANY($1::uuid[])', [createdUserIds]).catch(() => {});
  }
});

describe('Secure Admin-Controlled Promo Code & Salesperson Attribution Suite', () => {
  let adminCookie = null;
  let student1Cookie = null;
  let student2Cookie = null;
  let student3Cookie = null;
  let activeSp = null;
  let inactiveSp = null;
  let rahul500Id = null;
  let limited100Id = null;
  let generatedCode = null;
  let rahulOrderId = null;
  let rahulPaymentId = null;

  test('Unit: Trailing numeric suffix extraction and invalid format rejection', () => {
    const r500 = extractTrailingDiscount(normalizePromoCode('  rahul500  '), 149900, 100);
    assert.strictEqual(r500.ok, true);
    assert.strictEqual(r500.code, 'RAHUL500');
    assert.strictEqual(r500.discountINR, 500);
    assert.strictEqual(r500.finalINR, 999);

    const s100 = extractTrailingDiscount('STUDENT100', 149900, 100);
    assert.strictEqual(s100.ok, true);
    assert.strictEqual(s100.finalINR, 1399);

    const w250 = extractTrailingDiscount('WELCOME250', 149900, 100);
    assert.strictEqual(w250.ok, true);
    assert.strictEqual(w250.finalINR, 1249);

    for (const bad of ['rahul500', 'XYZ', 'XYZ0', 'XYZ000', 'XYZ1500', 'XYZ1499', 'XYZ-300', 'XYZ300ABC', '300XYZ']) {
      const res = extractTrailingDiscount(bad, 149900, 100);
      assert.strictEqual(res.ok, false, `Expected "${bad}" to be rejected`);
    }
  });

  test('Security: Unauthenticated & Student users cannot access Promo/Sales Admin APIs', async () => {
    const s1 = await request('/api/auth/register', {
      method: 'POST',
      body: { phone: `91${Math.floor(10000000 + Math.random() * 89999999)}`, password: 'Password123!', fullName: 'Promo Student 1' }
    });
    assert.strictEqual(s1.status, 201);
    student1Cookie = s1.sessionCookie;
    createdUserIds.push(s1.data.user.id);

    const s2 = await request('/api/auth/register', {
      method: 'POST',
      body: { phone: `92${Math.floor(10000000 + Math.random() * 89999999)}`, password: 'Password123!', fullName: 'Promo Student 2' }
    });
    student2Cookie = s2.sessionCookie;
    createdUserIds.push(s2.data.user.id);

    const s3 = await request('/api/auth/register', {
      method: 'POST',
      body: { phone: `93${Math.floor(10000000 + Math.random() * 89999999)}`, password: 'Password123!', fullName: 'Promo Student 3' }
    });
    student3Cookie = s3.sessionCookie;
    createdUserIds.push(s3.data.user.id);

    // Unauthenticated
    for (const ep of [
      ['GET', '/api/v1/admin/salespersons'],
      ['GET', '/api/v1/admin/promo-codes'],
      ['POST', '/api/v1/admin/promo-codes'],
      ['POST', '/api/v1/admin/promo-codes/generate'],
      ['GET', '/api/v1/admin/sales/reports']
    ]) {
      const unauth = await request(ep[1], { method: ep[0], body: ep[0] === 'POST' ? {} : undefined });
      assert.strictEqual(unauth.status, 401, `Unauthenticated ${ep[0]} ${ep[1]} must return 401`);
    }

    // Student Role (403 FORBIDDEN)
    for (const ep of [
      ['POST', '/api/v1/admin/salespersons', { name: 'Hack', referenceCode: 'HACK' }],
      ['POST', '/api/v1/admin/promo-codes', { code: 'HACK500' }],
      ['POST', '/api/v1/admin/promo-codes/generate', { prefix: 'HACK', discountINR: 500 }],
      ['PUT', '/api/v1/admin/promo-codes/00000000-0000-0000-0000-000000000000', { status: 'inactive' }],
      ['POST', '/api/v1/admin/promo-codes/00000000-0000-0000-0000-000000000000/activate', {}],
      ['POST', '/api/v1/admin/promo-codes/00000000-0000-0000-0000-000000000000/deactivate', {}],
      ['DELETE', '/api/v1/admin/promo-codes/00000000-0000-0000-0000-000000000000'],
      ['GET', '/api/v1/admin/sales/overview'],
      ['GET', '/api/v1/admin/sales/reports']
    ]) {
      const res = await request(ep[1], {
        method: ep[0],
        headers: { Cookie: `app_session=${student1Cookie}` },
        body: ep[2]
      });
      assert.strictEqual(res.status, 403, `Student ${ep[0]} ${ep[1]} must return 403`);
    }
  });

  test('Admin setup: Log in, create salespersons, register & generate promo codes', async () => {
    const loginRes = await request('/api/v1/admin/auth/login', {
      method: 'POST',
      body: { email: testAdminEmail, password: testAdminPassword }
    });
    assert.strictEqual(loginRes.status, 200);
    adminCookie = loginRes.sessionCookie;

    const sp1Res = await request('/api/v1/admin/salespersons', {
      method: 'POST',
      headers: { Cookie: `app_session=${adminCookie}` },
      body: { name: 'Rahul Sharma', referenceCode: `RAHUL_${Date.now()}`, phone: '9876543210', status: 'active' }
    });
    assert.strictEqual(sp1Res.status, 201);
    activeSp = sp1Res.data.salesperson;
    createdSalespersonIds.push(activeSp.id);

    const sp2Res = await request('/api/v1/admin/salespersons', {
      method: 'POST',
      headers: { Cookie: `app_session=${adminCookie}` },
      body: { name: 'Inactive Rep', referenceCode: `INACT_${Date.now()}`, status: 'inactive' }
    });
    assert.strictEqual(sp2Res.status, 201);
    inactiveSp = sp2Res.data.salesperson;
    createdSalespersonIds.push(inactiveSp.id);

    // Register RAHUL500 (₹500 off -> ₹999)
    const r500Code = `RAHULTEST${Date.now().toString().slice(-3)}500`.replace(/[0-9]+500$/, '500');
    // Wait: use unique prefix before 500 so multiple runs never collide
    const uniqueAlpha = crypto.randomBytes(2).toString('hex').toUpperCase().replace(/[0-9]/g, c => String.fromCharCode(65 + parseInt(c, 10)));
    const code500 = `RAHUL${uniqueAlpha}500`;
    const c1 = await request('/api/v1/admin/promo-codes', {
      method: 'POST',
      headers: { Cookie: `app_session=${adminCookie}` },
      body: { code: code500, salespersonId: activeSp.id, status: 'active' }
    });
    assert.strictEqual(c1.status, 201);
    assert.strictEqual(c1.data.promoCode.discount_inr, 500);
    assert.strictEqual(c1.data.promoCode.final_price_inr, 999);
    rahul500Id = c1.data.promoCode.id;
    global.__testCode500 = c1.data.promoCode.code;
    createdPromoIds.push(rahul500Id);

    // Auto-generate code (admin-only)
    const genRes = await request('/api/v1/admin/promo-codes/generate', {
      method: 'POST',
      headers: { Cookie: `app_session=${adminCookie}` },
      body: { prefix: 'NEET', discountINR: 250, salespersonId: activeSp.id, status: 'active' }
    });
    assert.strictEqual(genRes.status, 201);
    assert.ok(genRes.data.promoCode.code.endsWith('250'));
    assert.strictEqual(genRes.data.promoCode.final_price_inr, 1249);
    generatedCode = genRes.data.promoCode.code;
    createdPromoIds.push(genRes.data.promoCode.id);

    // Inactive promo code ABC200
    const inactCode = `ABC${uniqueAlpha}200`;
    const cInact = await request('/api/v1/admin/promo-codes', {
      method: 'POST',
      headers: { Cookie: `app_session=${adminCookie}` },
      body: { code: inactCode, salespersonId: activeSp.id, status: 'inactive' }
    });
    assert.strictEqual(cInact.status, 201);
    global.__testInactiveCode = cInact.data.promoCode.code;
    createdPromoIds.push(cInact.data.promoCode.id);

    // Expired promo code EXPIRED100
    const expCode = `EXP${uniqueAlpha}100`;
    const cExp = await request('/api/v1/admin/promo-codes', {
      method: 'POST',
      headers: { Cookie: `app_session=${adminCookie}` },
      body: {
        code: expCode,
        salespersonId: activeSp.id,
        expiresAt: new Date(Date.now() - 86400000).toISOString(),
        status: 'active'
      }
    });
    assert.strictEqual(cExp.status, 201);
    global.__testExpiredCode = cExp.data.promoCode.code;
    createdPromoIds.push(cExp.data.promoCode.id);

    // Limited promo code LIMITED100 (maxRedemptions = 1)
    const limCode = `LIM${uniqueAlpha}100`;
    const cLim = await request('/api/v1/admin/promo-codes', {
      method: 'POST',
      headers: { Cookie: `app_session=${adminCookie}` },
      body: { code: limCode, salespersonId: activeSp.id, maxRedemptions: 1, status: 'active' }
    });
    assert.strictEqual(cLim.status, 201);
    limited100Id = cLim.data.promoCode.id;
    global.__testLimitedCode = cLim.data.promoCode.code;
    createdPromoIds.push(limited100Id);

    // Assigning new code to inactive salesperson must be rejected
    const badSpAssign = await request('/api/v1/admin/promo-codes', {
      method: 'POST',
      headers: { Cookie: `app_session=${adminCookie}` },
      body: { code: `BADSP${uniqueAlpha}100`, salespersonId: inactiveSp.id, status: 'active' }
    });
    assert.strictEqual(badSpAssign.status, 400);
    assert.strictEqual(badSpAssign.data.error, 'SALESPERSON_INACTIVE');
  });

  test('Critical Registry Security: Unregistered, inactive & expired codes never apply or auto-create', async () => {
    for (const fakeCode of ['MNC600', 'XYZ300', 'RANDOM999']) {
      const valRes = await request('/api/payments/validate-promo', {
        method: 'POST',
        headers: { Cookie: `app_session=${student1Cookie}` },
        body: { promoCode: fakeCode }
      });
      assert.strictEqual(valRes.status, 400, `Unregistered "${fakeCode}" must reject`);
      assert.strictEqual(valRes.data.error, 'PROMO_INVALID');

      // Verify NEVER auto-created in DB
      const checkDb = await db.query('SELECT count(*)::int AS cnt FROM public.scale_promo_codes WHERE code = $1', [fakeCode]);
      assert.strictEqual(checkDb.rows[0].cnt, 0, `Unregistered "${fakeCode}" must never be inserted into scale_promo_codes`);
    }

    // Create-order with unregistered code must also fail
    const ordFake = await request('/api/payments/create-order', {
      method: 'POST',
      headers: { Cookie: `app_session=${student1Cookie}` },
      body: { promoCode: 'MNC600' }
    });
    assert.strictEqual(ordFake.status, 400);

    // Inactive & Expired codes reject
    const inactRes = await request('/api/payments/validate-promo', {
      method: 'POST',
      headers: { Cookie: `app_session=${student1Cookie}` },
      body: { promoCode: global.__testInactiveCode }
    });
    assert.strictEqual(inactRes.status, 400);

    const expRes = await request('/api/payments/validate-promo', {
      method: 'POST',
      headers: { Cookie: `app_session=${student1Cookie}` },
      body: { promoCode: global.__testExpiredCode }
    });
    assert.strictEqual(expRes.status, 400);

    // Valid registered code normalizes case & whitespace and calculates ₹999
    const valGood = await request('/api/payments/validate-promo', {
      method: 'POST',
      headers: { Cookie: `app_session=${student1Cookie}` },
      body: { promoCode: `  ${global.__testCode500.toLowerCase()}  ` }
    });
    assert.strictEqual(valGood.status, 200);
    assert.strictEqual(valGood.data.originalPriceINR, 1499);
    assert.strictEqual(valGood.data.discountINR, 500);
    assert.strictEqual(valGood.data.finalPriceINR, 999);
  });

  test('Tamper protection, stacking ban, verification & idempotent webhook settlement', async () => {
    // Stacking rejection
    const stackRes = await request('/api/payments/create-order', {
      method: 'POST',
      headers: { Cookie: `app_session=${student1Cookie}` },
      body: { promoCode: global.__testCode500, promoCodes: [global.__testCode500, generatedCode] }
    });
    assert.strictEqual(stackRes.status, 400);
    assert.strictEqual(stackRes.data.error, 'STACKING_PROHIBITED');

    // Tampered client price/discount/salespersonId is ignored; backend sets ₹999 (99900 paise)
    const ordRes = await request('/api/payments/create-order', {
      method: 'POST',
      headers: { Cookie: `app_session=${student1Cookie}` },
      body: {
        promoCode: global.__testCode500,
        priceINR: 1,
        amount: 100,
        discountINR: 1498,
        salespersonId: inactiveSp.id
      }
    });
    assert.strictEqual(ordRes.status, 201);
    assert.strictEqual(ordRes.data.amount, 99900);
    assert.strictEqual(ordRes.data.originalAmount, 149900);
    assert.strictEqual(ordRes.data.discountAmount, 50000);
    assert.strictEqual(ordRes.data.promoApplied, global.__testCode500);
    rahulOrderId = ordRes.data.orderId;
    createdOrderIds.push(rahulOrderId);

    // Amount mismatch rejected on verify
    rahulPaymentId = `pay_promo_${Date.now()}`;
    const validSig = crypto
      .createHmac('sha256', config.razorpay.keySecret)
      .update(`${rahulOrderId}|${rahulPaymentId}`)
      .digest('hex');

    const badAmtRes = await request('/api/payments/verify', {
      method: 'POST',
      headers: { Cookie: `app_session=${student1Cookie}` },
      body: { orderId: rahulOrderId, paymentId: rahulPaymentId, signature: validSig, amount: 100 }
    });
    assert.strictEqual(badAmtRes.status, 400);
    assert.strictEqual(badAmtRes.data.error, 'AMOUNT_MISMATCH');

    // Valid verify activates entitlement & counts 1 redemption
    const okVerify = await request('/api/payments/verify', {
      method: 'POST',
      headers: { Cookie: `app_session=${student1Cookie}` },
      body: { orderId: rahulOrderId, paymentId: rahulPaymentId, signature: validSig, amount: 99900, currency: 'INR', method: 'upi' }
    });
    assert.strictEqual(okVerify.status, 200);
    assert.strictEqual(okVerify.data.entitlement, 'active');

    // Duplicate webhook with mismatched amount rejects (400)
    const badWhPayload = {
      event: 'payment.captured',
      payload: { payment: { entity: { id: rahulPaymentId, order_id: rahulOrderId, amount: 100, currency: 'INR' } } }
    };
    const badWhSig = crypto.createHmac('sha256', config.razorpay.webhookSecret).update(JSON.stringify(badWhPayload)).digest('hex');
    const badWhRes = await request('/api/payments/webhook', {
      method: 'POST',
      headers: { 'x-razorpay-signature': badWhSig },
      body: badWhPayload
    });
    assert.strictEqual(badWhRes.status, 400);

    // Duplicate valid webhook is idempotent -> counter remains strictly 1
    const okWhPayload = {
      event: 'payment.captured',
      payload: { payment: { entity: { id: rahulPaymentId, order_id: rahulOrderId, amount: 99900, currency: 'INR', method: 'upi' } } }
    };
    const okWhSig = crypto.createHmac('sha256', config.razorpay.webhookSecret).update(JSON.stringify(okWhPayload)).digest('hex');
    const okWhRes = await request('/api/payments/webhook', {
      method: 'POST',
      headers: { 'x-razorpay-signature': okWhSig },
      body: okWhPayload
    });
    assert.strictEqual(okWhRes.status, 200);

    const pcRow = await db.query('SELECT successful_redemptions FROM public.scale_promo_codes WHERE id = $1', [rahul500Id]);
    assert.strictEqual(pcRow.rows[0].successful_redemptions, 1);
  });

  test('Abandonment slot release & Concurrent max_redemptions = 1 enforcement', async () => {
    // Student 2 creates order with LIMITED100 then abandons it -> releases pending slot
    const s2Ord = await request('/api/payments/create-order', {
      method: 'POST',
      headers: { Cookie: `app_session=${student2Cookie}` },
      body: { promoCode: global.__testLimitedCode }
    });
    assert.strictEqual(s2Ord.status, 201);
    createdOrderIds.push(s2Ord.data.orderId);

    const cancelRes = await request('/api/payments/cancel-order', {
      method: 'POST',
      headers: { Cookie: `app_session=${student2Cookie}` },
      body: { orderId: s2Ord.data.orderId, status: 'failed' }
    });
    assert.strictEqual(cancelRes.status, 200);

    // Concurrent race between student 2 and student 3 on maxRedemptions = 1
    const [raceA, raceB] = await Promise.all([
      request('/api/payments/create-order', {
        method: 'POST',
        headers: { Cookie: `app_session=${student2Cookie}` },
        body: { promoCode: global.__testLimitedCode }
      }),
      request('/api/payments/create-order', {
        method: 'POST',
        headers: { Cookie: `app_session=${student3Cookie}` },
        body: { promoCode: global.__testLimitedCode }
      })
    ]);

    if (raceA.data?.orderId) createdOrderIds.push(raceA.data.orderId);
    if (raceB.data?.orderId) createdOrderIds.push(raceB.data.orderId);

    const statuses = [raceA.status, raceB.status].sort();
    assert.deepStrictEqual(statuses, [201, 400], 'Strictly 1 concurrent order may reserve max_redemptions = 1');
  });

  test('Admin Reports, CSV Export, Edit, Soft-Delete & Refund Reconciliation', async () => {
    // Sales Overview & Attribution Report include RAHUL500 and Rahul Sharma before refund
    const ovRes = await request('/api/v1/admin/sales/overview', {
      headers: { Cookie: `app_session=${adminCookie}` }
    });
    assert.strictEqual(ovRes.status, 200);
    assert.ok(ovRes.data.overview.totalVerifiedPurchases >= 1);

    const repRes = await request(`/api/v1/admin/sales/reports?promoCodeId=${rahul500Id}`, {
      headers: { Cookie: `app_session=${adminCookie}` }
    });
    assert.strictEqual(repRes.status, 200);
    assert.strictEqual(repRes.data.purchases.length, 1);
    assert.strictEqual(repRes.data.purchases[0].promo_code_snapshot, global.__testCode500);
    assert.strictEqual(repRes.data.purchases[0].salesperson_name_snapshot, 'Rahul Sharma');
    assert.strictEqual(repRes.data.purchases[0].final_amount_inr, 999);

    const csvRes = await request(`/api/v1/admin/sales/reports/export?promoCodeId=${rahul500Id}`, {
      headers: { Cookie: `app_session=${adminCookie}` }
    });
    assert.strictEqual(csvRes.status, 200);
    assert.ok(csvRes.data.includes(global.__testCode500));
    assert.ok(csvRes.data.includes('Rahul Sharma'));

    // Edit maxRedemptions via admin PUT
    const editRes = await request(`/api/v1/admin/promo-codes/${rahul500Id}`, {
      method: 'PUT',
      headers: { Cookie: `app_session=${adminCookie}` },
      body: { maxRedemptions: 25 }
    });
    assert.strictEqual(editRes.status, 200);
    assert.strictEqual(editRes.data.promoCode.max_redemptions, 25);

    // Soft delete RAHUL500 -> rejected on validate-promo, historical order snapshots preserved
    const delRes = await request(`/api/v1/admin/promo-codes/${rahul500Id}`, {
      method: 'DELETE',
      headers: { Cookie: `app_session=${adminCookie}` }
    });
    assert.strictEqual(delRes.status, 200);

    const postDelValidate = await request('/api/payments/validate-promo', {
      method: 'POST',
      headers: { Cookie: `app_session=${student2Cookie}` },
      body: { promoCode: global.__testCode500 }
    });
    assert.strictEqual(postDelValidate.status, 400);

    // Refund webhook marks order/redemption refunded & decrements counter
    const refundPayload = {
      event: 'refund.processed',
      payload: {
        refund: { entity: { id: `rfnd_${Date.now()}`, payment_id: rahulPaymentId } },
        payment: { entity: { id: rahulPaymentId, order_id: rahulOrderId } }
      }
    };
    const refundSig = crypto.createHmac('sha256', config.razorpay.webhookSecret).update(JSON.stringify(refundPayload)).digest('hex');
    const refundRes = await request('/api/payments/webhook', {
      method: 'POST',
      headers: { 'x-razorpay-signature': refundSig },
      body: refundPayload
    });
    assert.strictEqual(refundRes.status, 200);

    const redempRow = await db.query('SELECT status FROM public.scale_promo_redemptions WHERE order_id = $1', [rahulOrderId]);
    assert.strictEqual(redempRow.rows[0].status, 'refunded');

    const pcAfterRefund = await db.query('SELECT successful_redemptions FROM public.scale_promo_codes WHERE id = $1', [rahul500Id]);
    assert.strictEqual(pcAfterRefund.rows[0].successful_redemptions, 0);

    const mockAfterRefund = await request('/api/mocks/2', {
      headers: { Cookie: `app_session=${student1Cookie}` }
    });
    assert.strictEqual(mockAfterRefund.status, 403, 'Refunded order must revoke paid mock entitlement');
  });
});

