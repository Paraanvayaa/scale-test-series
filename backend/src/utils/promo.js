const config = require('../config');

const PROMO_CODE_REGEX = /^[A-Z][A-Z0-9]*[0-9]+$/;

/**
 * Normalize raw promo code input (trim + uppercase).
 */
function normalizePromoCode(rawCode) {
  if (typeof rawCode !== 'string') return '';
  return rawCode.trim().toUpperCase();
}

/**
 * Validate format: starts with A-Z, contains only A-Z0-9, ends with trailing digits.
 */
function isValidPromoFormat(normalizedCode) {
  if (!normalizedCode || normalizedCode.length < 2 || normalizedCode.length > 32) {
    return false;
  }
  return PROMO_CODE_REGEX.test(normalizedCode);
}

/**
 * Extract trailing numeric discount from an already normalized & format-validated code.
 * Enforces positive integer discount, strictly less than product standard price,
 * and final payable >= configured minPayablePaise.
 */
function extractTrailingDiscount(normalizedCode, productPricePaise = config.product.pricePaise, minPayablePaise = config.product.minPayablePaise) {
  if (!isValidPromoFormat(normalizedCode)) {
    return {
      ok: false,
      error: 'INVALID_PROMO_FORMAT',
      message: 'Promo code must contain only letters and numbers and end with a numeric discount (e.g. RAHUL500).'
    };
  }

  const match = normalizedCode.match(/([0-9]+)$/);
  if (!match) {
    return {
      ok: false,
      error: 'MISSING_TRAILING_DISCOUNT',
      message: 'Promo code must end with a numeric discount amount.'
    };
  }

  const discountINR = parseInt(match[1], 10);
  if (!Number.isSafeInteger(discountINR) || discountINR <= 0) {
    return {
      ok: false,
      error: 'INVALID_DISCOUNT_AMOUNT',
      message: 'Promo code discount must be greater than ₹0.'
    };
  }

  const discountPaise = discountINR * 100;
  if (discountPaise >= productPricePaise) {
    return {
      ok: false,
      error: 'DISCOUNT_EXCEEDS_PRICE',
      message: `Discount ₹${discountINR} cannot equal or exceed the ₹${productPricePaise / 100} standard price.`
    };
  }

  const finalPaise = productPricePaise - discountPaise;
  if (finalPaise < minPayablePaise) {
    return {
      ok: false,
      error: 'BELOW_MIN_PAYABLE',
      message: `Final payable amount must be at least ₹${minPayablePaise / 100}.`
    };
  }

  return {
    ok: true,
    code: normalizedCode,
    discountINR,
    discountPaise,
    originalPaise: productPricePaise,
    originalINR: productPricePaise / 100,
    finalPaise,
    finalINR: finalPaise / 100
  };
}

module.exports = {
  PROMO_CODE_REGEX,
  normalizePromoCode,
  isValidPromoFormat,
  extractTrailingDiscount
};

