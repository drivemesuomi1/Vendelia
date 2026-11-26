-- Visma Pay payment channel (Kauppapaikka, interface wm3.2). See docs/visma-pay.md.
-- Idempotent: safe to run again. SQL Editor: wrap in BEGIN/COMMIT.

-- Each business is a sub-merchant of the Vendelia channel. Checkout is only allowed once Visma Pay has
-- approved the business's own merchant application ('completed') and its sub-merchant ID is recorded.
ALTER TABLE public.merchants
  ADD COLUMN IF NOT EXISTS visma_sub_merchant_id integer,
  ADD COLUMN IF NOT EXISTS visma_commission_level text,
  ADD COLUMN IF NOT EXISTS visma_application_id text,
  ADD COLUMN IF NOT EXISTS visma_application_status text NOT NULL DEFAULT 'not_started',
  ADD COLUMN IF NOT EXISTS visma_status_updated_at timestamptz;

DO $$ BEGIN
  ALTER TABLE public.merchants ADD CONSTRAINT merchants_visma_application_status_check CHECK (visma_application_status IN
    ('not_started', 'in_progress', 'awaiting_signature', 'signing_error', 'signed', 'completed', 'signature_cancelled', 'rejected'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.merchants ADD CONSTRAINT merchants_visma_sub_merchant_id_check CHECK (visma_sub_merchant_id IS NULL OR visma_sub_merchant_id > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

COMMENT ON COLUMN public.merchants.visma_sub_merchant_id IS 'Visma Pay sub-merchant ID connected to the Vendelia channel (product merchant_id).';
COMMENT ON COLUMN public.merchants.visma_commission_level IS 'Visma Pay commission level code (product cp); NULL uses VISMA_PAY_COMMISSION_LEVEL.';
COMMENT ON COLUMN public.merchants.visma_application_status IS 'Visma Pay merchant application status, as reported by the Boarding API / Partner Portal.';
COMMENT ON COLUMN public.merchants.visma_application_id IS 'Visma Pay Boarding API boarding ID; the business fills the form at https://signup.vismapay.com/{id}.';
CREATE INDEX IF NOT EXISTS merchants_visma_application_id_idx ON public.merchants(visma_application_id) WHERE visma_application_id IS NOT NULL;

-- What a payment was created with, so callbacks and refunds use the same values.
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS payment_provider text,
  ADD COLUMN IF NOT EXISTS payment_token text,
  ADD COLUMN IF NOT EXISTS payment_settled boolean,
  ADD COLUMN IF NOT EXISTS payment_incident_id text,
  ADD COLUMN IF NOT EXISTS payment_failed_at timestamptz;
CREATE INDEX IF NOT EXISTS orders_pending_provider_idx ON public.orders(payment_provider, created_at) WHERE status = 'pending';

ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS visma_sub_merchant_id integer,
  ADD COLUMN IF NOT EXISTS visma_commission_level text;

ALTER TABLE public.vouchers
  ADD COLUMN IF NOT EXISTS provider_refund_id text;
