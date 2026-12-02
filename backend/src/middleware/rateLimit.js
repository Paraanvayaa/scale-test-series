const rateLimit = require('express-rate-limit');

function createLimiter({ windowMs, limit, message }) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (req, res) => {
      res.status(429).json({
        error: 'TOO_MANY_REQUESTS',
        message
      });
    }
  });
}

// Strict rate limit for student auth mutations (login, register, Google SSO, password change)
const authMutationLimiter = createLimiter({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 15,
  message: 'Too many authentication attempts from this IP. Please try again after 15 minutes.'
});

// General rate limit for all authentication endpoints (/api/auth/*)
const authGeneralLimiter = createLimiter({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 120,
  message: 'Too many authentication requests. Please slow down and try again shortly.'
});

// Strict brute-force rate limit for administrator login (/api/admin/auth/login & /api/v1/admin/auth/login)
const adminLoginLimiter = createLimiter({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 10,
  message: 'Too many administrator login attempts. Please wait 15 minutes before trying again.'
});

// Rate limit for all administrative operations (/api/admin/* & /api/v1/admin/*)
const adminApiLimiter = createLimiter({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 100,
  message: 'Administrator API rate limit exceeded. Please try again shortly.'
});

// Rate limit for payment order creation & verification
const paymentApiLimiter = createLimiter({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 30,
  message: 'Too many payment requests. Please wait a few minutes before retrying.'
});

module.exports = {
  createLimiter,
  authMutationLimiter,
  authGeneralLimiter,
  adminLoginLimiter,
  adminApiLimiter,
  paymentApiLimiter
};

