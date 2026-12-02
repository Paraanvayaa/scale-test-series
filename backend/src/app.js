const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const path = require('path');
const config = require('./config');
const { db } = require('./db/supabase');

const authRoutes = require('./routes/auth');
const paymentRoutes = require('./routes/payments');
const mockRoutes = require('./routes/mocks');
const adminRoutes = require('./routes/admin');

const app = express();

// Trust reverse proxy (Render / Cloudflare) for accurate req.ip rate limiting
app.set('trust proxy', 1);

// Security Headers
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' }
}));

// Strict CORS Allowlist with Credential Support for HttpOnly Cookies
const allowedOrigins = new Set([
  config.frontendOrigin,
  ...config.allowedOrigins,
  'https://scaletestseries.web.app',
  'https://scaletestseries.firebaseapp.com',
  'https://scale-test-series-backend.onrender.com'
].filter(Boolean));

if (config.nodeEnv !== 'production') {
  [
    'http://localhost:3000',
    'http://localhost:4000',
    'http://127.0.0.1:4000',
    'http://localhost:5000',
    'http://127.0.0.1:5000',
    'http://localhost:8080',
    'http://127.0.0.1:8080'
  ].forEach(o => allowedOrigins.add(o));
}

app.use(cors((req, callback) => {
  const origin = req.header('Origin');

  // Non-browser clients (curl, webhooks, mobile apps, server-to-server)
  if (!origin) {
    return callback(null, {
      origin: false,
      credentials: true
    });
  }

  // Allow exact allowlisted origins or same-origin requests to this server host
  const host = req.header('Host');
  const isSameOrigin = host && (origin === `https://${host}` || origin === `http://${host}`);

  if (allowedOrigins.has(origin) || isSameOrigin) {
    return callback(null, {
      origin: true,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'x-razorpay-signature']
    });
  }

  const corsErr = new Error(`CORS policy does not allow access from origin: ${origin}`);
  corsErr.status = 403;
  corsErr.code = 'CORS_FORBIDDEN';
  return callback(corsErr);
}));

app.use(cookieParser());

// Webhook route needs raw body for HMAC signature verification
app.use('/api/payments/webhook', express.raw({ type: '*/*' }));

// JSON parser for all other routes
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Health Check Endpoint (DEP-03 on Render)
app.get('/health', async (req, res) => {
  let dbConnected = false;
  try {
    await db.verifyConnection();
    dbConnected = true;
  } catch (err) {
    console.error('[Health Check DB Error]:', err.message);
  }

  const statusCode = dbConnected ? 200 : 503;
  res.status(statusCode).json({
    status: dbConnected ? 'healthy' : 'degraded',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    service: 'Scale Test Series Backend',
    version: '1.0.0',
    database: dbConnected ? 'supabase-postgresql' : 'disconnected',
    payments: config.razorpay.keyId && config.razorpay.keySecret ? 'configured' : 'unconfigured'
  });
});

// Mount API Routes
app.use('/api/auth', authRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/mocks', mockRoutes);
app.use('/api/v1/admin', adminRoutes);
app.use('/api/admin', adminRoutes);

// Static Web Hosting (Serve Admin Portal & Mock Tests UI)
const mockTestsDir = path.join(__dirname, '../../mock_tests');
app.use('/admin', express.static(path.join(mockTestsDir, 'admin')));
app.use(express.static(mockTestsDir));

// 404 Handler
app.use((req, res) => {
  res.status(404).json({ error: 'NOT_FOUND', message: `Route ${req.method} ${req.url} not found.` });
});

// Central Error Handler
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) {
    console.error('[Unhandled Server Error]:', err);
  }
  res.status(status).json({
    error: err.code || 'INTERNAL_SERVER_ERROR',
    message: err.message || 'An unexpected error occurred.'
  });
});

module.exports = app;
