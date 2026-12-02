-- ====================================================================
-- SCALE TEST SERIES - MOBILE NUMBER AUTHENTICATION MIGRATION
-- Allows student accounts with mobile number (phone) and no email.
-- Enforces unique mobile numbers across active accounts.
-- ====================================================================

ALTER TABLE public.scale_users
  ALTER COLUMN email DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_scale_users_phone_active
  ON public.scale_users (phone)
  WHERE phone IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_scale_users_phone
  ON public.scale_users (phone);

