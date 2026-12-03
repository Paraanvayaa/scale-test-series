const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../.env') });

const extraOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map(o => o.trim())
  .filter(Boolean);

const config = {
  port: parseInt(process.env.PORT || '4000', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  frontendOrigin: process.env.FRONTEND_ORIGIN || 'https://scaletestseries.web.app',
  allowedOrigins: extraOrigins,

  // Product & Pricing Configuration (Server-Side Source of Truth)
  product: {
    code: 'SCALE_NEET_60_MOCKS',
    name: 'Scale Test Series All-Access Master Pass',
    pricePaise: 149900, // ₹1,499 INR standard price
    minPayablePaise: 100, // Minimum ₹1 INR payable after any promo discount
    currency: 'INR',
    freeDemoMocks: [1, 21, 41]
  },

  // Supabase & PostgreSQL Configuration (Mandatory - No In-Memory Fallback)
  supabase: {
    url: process.env.SUPABASE_URL || '',
    anonKey: process.env.SUPABASE_ANON_KEY || '',
    serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
    databaseUrl: process.env.DATABASE_URL || ''
  },

  // Razorpay Configuration
  razorpay: {
    keyId: process.env.RAZORPAY_KEY_ID || '',
    keySecret: process.env.RAZORPAY_KEY_SECRET || '',
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || ''
  },

  // Application Session & Cookie Settings
  session: {
    cookieName: 'app_session',
    tokenBytes: 32, // 32 bytes = 64 hex chars opaque token
    cookieMaxAgeMs: 30 * 24 * 60 * 60 * 1000 // 30 days
  }
};

module.exports = config;
