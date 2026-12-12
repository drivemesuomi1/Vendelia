-- Commission per business, and the rate each sale was made at. See docs/visma-pay.md.
-- Idempotent: safe to run again. Apply BEFORE deploying the code: business sign-in reads the new column.

ALTER TABLE public.merchants ADD COLUMN IF NOT EXISTS commission_bps integer;
DO $$ BEGIN
  ALTER TABLE public.merchants ADD CONSTRAINT merchants_commission_bps_check CHECK (commission_bps IS NULL OR commission_bps BETWEEN 0 AND 5000);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
COMMENT ON COLUMN public.merchants.commission_bps IS 'Vendelia commission on the VAT-exclusive price, basis points; NULL uses COMMISSION_BPS.';

-- Snapshot at purchase, so a later rate change never alters old sales. NULL (sales before this) means the platform rate.
ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS commission_bps integer,
  ADD COLUMN IF NOT EXISTS commission_vat_bps integer;
