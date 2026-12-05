-- מנוי לעסקים (business) — company twin subscription type.
-- Safe to re-run.

DO $$
DECLARE
  con_name text;
BEGIN
  SELECT conname INTO con_name
  FROM pg_constraint
  WHERE conrelid = 'public.subscriptions'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) ILIKE '%subscription_type%';
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.subscriptions DROP CONSTRAINT %I', con_name);
  END IF;
END $$;

ALTER TABLE public.subscriptions
  ADD CONSTRAINT subscriptions_subscription_type_check
  CHECK (subscription_type IN ('user', 'broker', 'company', 'business', 'professional', 'project_marketer'));

DO $$
DECLARE
  con_name text;
BEGIN
  SELECT conname INTO con_name
  FROM pg_constraint
  WHERE conrelid = 'public.ads'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) ILIKE '%subscription_type%';
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.ads DROP CONSTRAINT %I', con_name);
  END IF;
END $$;

ALTER TABLE public.ads
  ADD CONSTRAINT ads_subscription_type_check
  CHECK (subscription_type IS NULL OR subscription_type IN ('user', 'broker', 'company', 'business', 'professional', 'project_marketer'));

NOTIFY pgrst, 'reload schema';
