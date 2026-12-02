const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const app = require('../src/app');
const config = require('../src/config');
const { db } = require('../src/db/supabase');

let server;
let baseUrl;
const createdUserIds = [];

before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      const port = server.address().port;
      baseUrl = `http://localhost:${port}`;
      resolve();
    });
  });
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  if (createdUserIds.length > 0) {
    await db.query('DELETE FROM public.scale_payments WHERE order_id IN (SELECT order_id FROM public.scale_orders WHERE user_id = ANY($1::uuid[]))', [createdUserIds]).catch(() => {});
    await db.query('DELETE FROM public.scale_user_entitlements WHERE user_id = ANY($1::uuid[])', [createdUserIds]).catch(() => {});
    await db.query('DELETE FROM public.scale_orders WHERE user_id = ANY($1::uuid[])', [createdUserIds]).catch(() => {});
    await db.query('DELETE FROM public.scale_user_sessions WHERE user_id = ANY($1::uuid[])', [createdUserIds]).catch(() => {});
    await db.query('DELETE FROM public.scale_users WHERE id = ANY($1::uuid[])', [createdUserIds]).catch(() => {});
  }
  await db.pool.end().catch(() => {});
});

async function request(reqPath, options = {}) {
  const url = `${baseUrl}${reqPath}`;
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

describe('Security Hardening Verification Suite', () => {
  test('CORS: Allows trusted frontend origin with credentials', async () => {
    const res = await request('/health', {
      headers: { Origin: 'https://scaletestseries.web.app' }
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('access-control-allow-origin'), 'https://scaletestseries.web.app');
    assert.strictEqual(res.headers.get('access-control-allow-credentials'), 'true');
  });

  test('CORS: Rejects untrusted arbitrary origins and wildcard *.web.app spoofs', async () => {
    for (const evilOrigin of ['https://evil-attacker.com', 'https://attacker.web.app', 'https://phish.firebaseapp.com']) {
      const res = await request('/health', {
        headers: { Origin: evilOrigin }
      });
      assert.strictEqual(res.status, 403, `Expected 403 for ${evilOrigin}`);
      assert.strictEqual(res.data.error, 'CORS_FORBIDDEN');
      assert.strictEqual(res.headers.get('access-control-allow-origin'), null);
    }
  });

  test('Payment Verify: Rejects missing signature and MOCK_TEST_VALID_SIGNATURE bypass', async () => {
    const phone = `95${String(Math.floor(10000000 + Math.random() * 89999999))}`;
    const reg = await request('/api/auth/register', {
      method: 'POST',
      headers: { 'X-Forwarded-For': '203.0.113.10' },
      body: { phone, password: 'SecurePassword123!', fullName: 'Security Test User' }
    });
    assert.strictEqual(reg.status, 201);
    createdUserIds.push(reg.data.user.id);
    const cookie = reg.sessionCookie;

    const orderRes = await request('/api/payments/create-order', {
      method: 'POST',
      headers: { Cookie: `app_session=${cookie}`, 'X-Forwarded-For': '203.0.113.10' },
      body: {}
    });
    assert.strictEqual(orderRes.status, 201);
    const orderId = orderRes.data.orderId;

    // 1. Missing signature must fail with 400 INVALID_PAYMENT_DATA
    const missingSig = await request('/api/payments/verify', {
      method: 'POST',
      headers: { Cookie: `app_session=${cookie}`, 'X-Forwarded-For': '203.0.113.10' },
      body: { orderId, paymentId: 'pay_test_missing_sig' }
    });
    assert.strictEqual(missingSig.status, 400);
    assert.strictEqual(missingSig.data.error, 'INVALID_PAYMENT_DATA');

    // 2. Old MOCK_TEST_VALID_SIGNATURE bypass must fail with 400 INVALID_SIGNATURE
    const mockSig = await request('/api/payments/verify', {
      method: 'POST',
      headers: { Cookie: `app_session=${cookie}`, 'X-Forwarded-For': '203.0.113.10' },
      body: {
        orderId,
        paymentId: 'pay_test_mock_sig',
        signature: 'MOCK_TEST_VALID_SIGNATURE'
      }
    });
    assert.strictEqual(mockSig.status, 400);
    assert.strictEqual(mockSig.data.error, 'INVALID_SIGNATURE');

    // 3. Valid cryptographic HMAC signature succeeds
    const paymentId = `pay_valid_${Date.now()}`;
    const validSig = crypto
      .createHmac('sha256', config.razorpay.keySecret)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    const validRes = await request('/api/payments/verify', {
      method: 'POST',
      headers: { Cookie: `app_session=${cookie}`, 'X-Forwarded-For': '203.0.113.10' },
      body: { orderId, paymentId, signature: validSig, method: 'upi' }
    });
    assert.strictEqual(validRes.status, 200);
    assert.strictEqual(validRes.data.success, true);
  });

  test('Rate Limiting: Auth login enforces 429 TOO_MANY_REQUESTS after threshold', async () => {
    const testIp = '203.0.113.101';
    let lastRes = null;
    for (let i = 0; i < 16; i++) {
      lastRes = await request('/api/auth/login', {
        method: 'POST',
        headers: { 'X-Forwarded-For': testIp },
        body: { phone: '9999999990', password: 'WrongPassword123!' }
      });
      if (i === 0) {
        assert.ok(lastRes.headers.get('ratelimit'), 'RateLimit header should be present');
      }
    }
    assert.strictEqual(lastRes.status, 429);
    assert.strictEqual(lastRes.data.error, 'TOO_MANY_REQUESTS');
  });

  test('Mobile Auth & Google SSO Removal: Enforces mobile validation, normalizes +91, and returns 404 on /google-sso', async () => {
    const ssoRes = await request('/api/auth/google-sso', {
      method: 'POST',
      headers: { 'X-Forwarded-For': '203.0.113.104' },
      body: { email: 'blocked@test.com', fullName: 'Blocked SSO' }
    });
    assert.strictEqual(ssoRes.status, 404);

    const badPhoneRes = await request('/api/auth/register', {
      method: 'POST',
      headers: { 'X-Forwarded-For': '203.0.113.104' },
      body: { phone: '12345', password: 'SecurePassword123!', fullName: 'Bad Phone' }
    });
    assert.strictEqual(badPhoneRes.status, 400);
    assert.strictEqual(badPhoneRes.data.error, 'INVALID_PHONE');

    const basePhone = `94${String(Math.floor(10000000 + Math.random() * 89999999))}`;
    const regRes = await request('/api/auth/register', {
      method: 'POST',
      headers: { 'X-Forwarded-For': '203.0.113.104' },
      body: { phone: `+91 ${basePhone}`, password: 'SecurePassword123!', fullName: 'Mobile User' }
    });
    assert.strictEqual(regRes.status, 201);
    assert.strictEqual(regRes.data.user.phone, basePhone);
    createdUserIds.push(regRes.data.user.id);

    const loginRes = await request('/api/auth/login', {
      method: 'POST',
      headers: { 'X-Forwarded-For': '203.0.113.104' },
      body: { phone: basePhone, password: 'SecurePassword123!' }
    });
    assert.strictEqual(loginRes.status, 200);
    assert.strictEqual(loginRes.data.user.phone, basePhone);

    const html = fs.readFileSync(path.resolve(__dirname, '../../mock_tests/index.html'), 'utf8');
    assert.ok(!html.includes('googleSsoBtn'), 'Frontend must not contain Google SSO button');
    assert.ok(!html.includes('handleGoogleSignIn'), 'Frontend must not contain Google SSO handler');
    assert.ok(!html.includes('authEmail') && !html.includes('regEmail'), 'Frontend must not use email auth inputs');
    assert.ok(html.includes('id="authPhone"') && html.includes('id="regPhone"'), 'Frontend must use mobile number inputs');
  });

  test('Rate Limiting: Admin login & admin APIs enforce 429 TOO_MANY_REQUESTS', async () => {
    const loginTestIp = '203.0.113.102';
    let loginRes = null;
    for (let i = 0; i < 11; i++) {
      loginRes = await request('/api/v1/admin/auth/login', {
        method: 'POST',
        headers: { 'X-Forwarded-For': loginTestIp },
        body: { email: 'admin_rate@scaletest.test', password: 'WrongPassword123!' }
      });
    }
    assert.strictEqual(loginRes.status, 429);
    assert.strictEqual(loginRes.data.error, 'TOO_MANY_REQUESTS');

    const apiTestIp = '203.0.113.103';
    let apiRes = null;
    for (let i = 0; i < 101; i++) {
      apiRes = await request('/api/v1/admin/dashboard/overview', {
        headers: { 'X-Forwarded-For': apiTestIp }
      });
    }
    assert.strictEqual(apiRes.status, 429);
    assert.strictEqual(apiRes.data.error, 'TOO_MANY_REQUESTS');
  });

  test('Database Fail-Closed: Refuses to start with in-memory fallback when SUPABASE_URL or DATABASE_URL is missing', () => {
    const backendDir = path.resolve(__dirname, '..');

    const noSupabase = spawnSync(process.execPath, ['-e', "require('./src/db/supabase')"], {
      cwd: backendDir,
      env: { ...process.env, SUPABASE_URL: '', DATABASE_URL: process.env.DATABASE_URL || 'postgresql://dummy' },
      encoding: 'utf8'
    });
    assert.notStrictEqual(noSupabase.status, 0);
    assert.ok(noSupabase.stderr.includes('[Database FATAL]'), 'Must fail fatally without valid SUPABASE_URL');

    const noDbUrl = spawnSync(process.execPath, ['-e', "require('./src/db/supabase')"], {
      cwd: backendDir,
      env: { ...process.env, SUPABASE_URL: 'https://example.supabase.co', DATABASE_URL: '' },
      encoding: 'utf8'
    });
    assert.notStrictEqual(noDbUrl.status, 0);
    assert.ok(noDbUrl.stderr.includes('[Database FATAL]'), 'Must fail fatally without DATABASE_URL');
  });

  test('Repository Hygiene: Zero exposed secrets or mock bypass tokens in tracked config/scripts', () => {
    const rootDir = path.resolve(__dirname, '../..');

    // 1. render.yaml must use sync: false for all secrets/DB URLs and contain no postgres URI or live secret values
    const renderYaml = fs.readFileSync(path.join(rootDir, 'render.yaml'), 'utf8');
    assert.ok(!/postgresql:\/\//i.test(renderYaml), 'render.yaml must not contain a database URI');
    assert.ok(!/rzp_live_/i.test(renderYaml), 'render.yaml must not contain live Razorpay keys');
    for (const key of ['DATABASE_URL', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET']) {
      assert.match(renderYaml, new RegExp(`- key: ${key}\\r?\\n\\s+sync: false`), `${key} in render.yaml must use sync: false`);
    }

    // 2. .env.example must only contain placeholder values
    const envExample = fs.readFileSync(path.join(rootDir, 'backend/.env.example'), 'utf8');
    assert.ok(!/rzp_live_/i.test(envExample), 'backend/.env.example must not contain live Razorpay key IDs');
    assert.match(envExample, /RAZORPAY_KEY_SECRET=your_/, 'RAZORPAY_KEY_SECRET in .env.example must be a placeholder');
    assert.match(envExample, /RAZORPAY_WEBHOOK_SECRET=your_/, 'RAZORPAY_WEBHOOK_SECRET in .env.example must be a placeholder');
    assert.match(envExample, /DATABASE_URL=postgresql:\/\/postgres\.<project-ref>:<db-password>@/, 'DATABASE_URL in .env.example must be a placeholder');

    // 3. Scripts must never hardcode database URIs or fallback passwords
    for (const rel of [
      'backend/scripts/bootstrap_super_admin.js',
      'backend/scripts/migrate_admin_schema.js',
      'backend/scripts/migrate_live_db.js'
    ]) {
      const content = fs.readFileSync(path.join(rootDir, rel), 'utf8');
      assert.ok(!/postgresql:\/\//i.test(content), `${rel} must not hardcode PostgreSQL connection URI`);
      assert.ok(!/INITIAL_ADMIN_PASSWORD\s*\|\|\s*['"`]/i.test(content), `${rel} must not define a hardcoded admin password fallback`);
    }

    // 4. payments.js must not contain the legacy mock bypass signature string
    const paymentsJs = fs.readFileSync(path.join(rootDir, 'backend/src/routes/payments.js'), 'utf8');
    const mockToken = ['MOCK', 'TEST', 'VALID', 'SIGNATURE'].join('_');
    assert.ok(!paymentsJs.includes(mockToken), 'payments.js must not contain mock bypass signature string');
  });
});

