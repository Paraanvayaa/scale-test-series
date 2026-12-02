/**
 * Normalize and validate mobile phone numbers.
 * - Normalizes Indian 10-digit numbers (with optional +91, 91, or leading 0) to 10 digits.
 * - Accepts 10-15 digit international mobile numbers.
 * Returns normalized string or null if invalid.
 */
function normalizePhone(rawPhone) {
  if (rawPhone === undefined || rawPhone === null) return null;
  const cleaned = String(rawPhone).trim().replace(/[\s()-]/g, '');
  if (!cleaned) return null;

  const indianMatch = cleaned.match(/^(?:\+91|91|0)?([6-9]\d{9})$/);
  if (indianMatch) {
    return indianMatch[1];
  }

  if (/^\+?[1-9]\d{9,14}$/.test(cleaned)) {
    return cleaned;
  }

  return null;
}

module.exports = { normalizePhone };

