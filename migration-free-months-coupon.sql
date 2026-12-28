-- Coupons that open a business account for free months, after which it locks until payment.
-- Only accounts opened with such a coupon get payment_due_at; every other account is untouched.
-- Safe to run more than once. The app's public key can't read or change these columns.
alter table public.promo_codes
  add column if not exists free_months integer check (free_months > 0);
comment on column public.promo_codes.free_months is
  'Total free months. The account locks when they end. NULL = an ordinary coupon that adds bonus_months.';

alter table public.subscriptions
  add column if not exists free_months integer,
  add column if not exists payment_due_at timestamptz,
  add column if not exists payment_request_sent_at timestamptz;
comment on column public.subscriptions.payment_due_at is
  'The account is locked from this moment. NULL = never locks. After a payment, set NULL or the next date.';

insert into public.promo_codes (code, bonus_listings, bonus_months, free_months, description)
values ('PI2701', 0, 0, 3, '3 חודשים חינם, ואז נעילה עד לתשלום')
on conflict (code) do nothing;
