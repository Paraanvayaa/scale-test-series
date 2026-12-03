-- ====================================================================
-- SCALE TEST SERIES - PROMO CODES, SALESPERSONS & ATTRIBUTION SCHEMA
-- Isolated with scale_ prefix; enforces DB integrity and RLS.
-- ====================================================================

-- 1. Salespersons Registry
CREATE TABLE IF NOT EXISTS public.scale_salespersons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  reference_code TEXT NOT NULL UNIQUE,
  email TEXT,
  phone TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_by_admin_id UUID REFERENCES public.scale_users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_scale_salespersons_status ON public.scale_salespersons(status);

-- 2. Admin-Created Promo Codes Registry
CREATE TABLE IF NOT EXISTS public.scale_promo_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL CHECK (code = UPPER(code) AND code ~ '^[A-Z][A-Z0-9]*[0-9]+$'),
  salesperson_id UUID NOT NULL REFERENCES public.scale_salespersons(id) ON DELETE RESTRICT,
  product_code VARCHAR(50) NOT NULL DEFAULT 'SCALE_NEET_60_MOCKS',
  discount_type VARCHAR(20) NOT NULL DEFAULT 'FIXED_AMOUNT' CHECK (discount_type = 'FIXED_AMOUNT'),
  discount_value_paise BIGINT NOT NULL CHECK (discount_value_paise > 0),
  max_redemptions INTEGER CHECK (max_redemptions IS NULL OR max_redemptions > 0),
  successful_redemptions INTEGER NOT NULL DEFAULT 0 CHECK (successful_redemptions >= 0),
  valid_from TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_by_admin_id UUID NOT NULL REFERENCES public.scale_users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  deleted_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_scale_promo_codes_active_code
  ON public.scale_promo_codes (UPPER(code))
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_scale_promo_codes_salesperson ON public.scale_promo_codes(salesperson_id);
CREATE INDEX IF NOT EXISTS idx_scale_promo_codes_status ON public.scale_promo_codes(status) WHERE deleted_at IS NULL;

-- 3. Extend scale_orders with promo & pricing snapshot columns
ALTER TABLE public.scale_orders
  ADD COLUMN IF NOT EXISTS original_amount_paise BIGINT,
  ADD COLUMN IF NOT EXISTS discount_amount_paise BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS final_amount_paise BIGINT,
  ADD COLUMN IF NOT EXISTS promo_code_id UUID REFERENCES public.scale_promo_codes(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS promo_code_snapshot TEXT,
  ADD COLUMN IF NOT EXISTS salesperson_id UUID REFERENCES public.scale_salespersons(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS salesperson_name_snapshot TEXT;

UPDATE public.scale_orders
SET original_amount_paise = COALESCE(original_amount_paise, amount_paise),
    final_amount_paise = COALESCE(final_amount_paise, amount_paise)
WHERE original_amount_paise IS NULL OR final_amount_paise IS NULL;

-- 4. Promo Redemptions & Salesperson Attribution Ledger
CREATE TABLE IF NOT EXISTS public.scale_promo_redemptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  promo_code_id UUID REFERENCES public.scale_promo_codes(id) ON DELETE SET NULL,
  salesperson_id UUID REFERENCES public.scale_salespersons(id) ON DELETE SET NULL,
  student_user_id UUID NOT NULL REFERENCES public.scale_users(id) ON DELETE RESTRICT,
  order_id VARCHAR(100) NOT NULL UNIQUE REFERENCES public.scale_orders(order_id) ON DELETE CASCADE,
  payment_id VARCHAR(100),
  product_code VARCHAR(50) NOT NULL DEFAULT 'SCALE_NEET_60_MOCKS',
  original_amount_paise BIGINT NOT NULL,
  discount_amount_paise BIGINT NOT NULL,
  final_amount_paise BIGINT NOT NULL,
  promo_code_snapshot TEXT NOT NULL,
  salesperson_name_snapshot TEXT NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'failed', 'expired', 'refunded')),
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_scale_promo_redemptions_promo ON public.scale_promo_redemptions(promo_code_id);
CREATE INDEX IF NOT EXISTS idx_scale_promo_redemptions_salesperson ON public.scale_promo_redemptions(salesperson_id);
CREATE INDEX IF NOT EXISTS idx_scale_promo_redemptions_student ON public.scale_promo_redemptions(student_user_id);
CREATE INDEX IF NOT EXISTS idx_scale_promo_redemptions_status ON public.scale_promo_redemptions(status);

-- 5. Update Idempotent Entitlement Activation Function to atomically finalize promo attribution once
CREATE OR REPLACE FUNCTION public.scale_activate_entitlement_idempotent(
  p_user_id UUID,
  p_order_id VARCHAR(100),
  p_payment_id VARCHAR(100),
  p_amount_paise INTEGER,
  p_currency VARCHAR(10),
  p_method VARCHAR(50),
  p_signature VARCHAR(255),
  p_raw_payload JSONB
)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $$
DECLARE
  v_redemption_id UUID;
  v_redemption_status VARCHAR(20);
  v_promo_code_id UUID;
BEGIN
  UPDATE public.scale_orders
  SET status = 'paid',
      updated_at = timezone('utc'::text, now())
  WHERE order_id = p_order_id;

  INSERT INTO public.scale_payments (
    order_id,
    payment_id,
    amount_paise,
    currency,
    status,
    method,
    signature,
    verified_at,
    raw_payload
  )
  VALUES (
    p_order_id,
    p_payment_id,
    p_amount_paise,
    p_currency,
    'captured',
    p_method,
    p_signature,
    timezone('utc'::text, now()),
    p_raw_payload
  )
  ON CONFLICT (payment_id) DO UPDATE
  SET status = 'captured',
      verified_at = timezone('utc'::text, now());

  INSERT INTO public.scale_user_entitlements (
    user_id,
    product_code,
    status,
    granted_via_order_id,
    granted_at
  )
  VALUES (
    p_user_id,
    'SCALE_NEET_60_MOCKS',
    'active',
    p_order_id,
    timezone('utc'::text, now())
  )
  ON CONFLICT (user_id, product_code) DO UPDATE
  SET status = 'active',
      granted_via_order_id = p_order_id;

  -- Idempotently finalize promo redemption attribution & counter at most once per order
  SELECT id, status, promo_code_id
  INTO v_redemption_id, v_redemption_status, v_promo_code_id
  FROM public.scale_promo_redemptions
  WHERE order_id = p_order_id
  FOR UPDATE;

  IF v_redemption_id IS NOT NULL AND v_redemption_status <> 'paid' THEN
    UPDATE public.scale_promo_redemptions
    SET status = 'paid',
        payment_id = p_payment_id,
        verified_at = timezone('utc'::text, now()),
        updated_at = timezone('utc'::text, now())
    WHERE id = v_redemption_id;

    IF v_promo_code_id IS NOT NULL THEN
      UPDATE public.scale_promo_codes
      SET successful_redemptions = successful_redemptions + 1,
          updated_at = timezone('utc'::text, now())
      WHERE id = v_promo_code_id;
    END IF;
  END IF;

  RETURN TRUE;
END;
$$;

-- 6. Row Level Security: Deny all direct client/anon/authenticated PostgREST access.
-- Backend connects as privileged PostgreSQL owner/service role.
ALTER TABLE public.scale_salespersons ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scale_promo_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scale_promo_redemptions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.scale_salespersons FROM PUBLIC;
REVOKE ALL ON TABLE public.scale_promo_codes FROM PUBLIC;
REVOKE ALL ON TABLE public.scale_promo_redemptions FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.scale_salespersons FROM anon;
    REVOKE ALL ON TABLE public.scale_promo_codes FROM anon;
    REVOKE ALL ON TABLE public.scale_promo_redemptions FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.scale_salespersons FROM authenticated;
    REVOKE ALL ON TABLE public.scale_promo_codes FROM authenticated;
    REVOKE ALL ON TABLE public.scale_promo_redemptions FROM authenticated;
  END IF;
END $$;

