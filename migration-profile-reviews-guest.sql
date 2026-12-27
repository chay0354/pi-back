-- Reviews without an account: one per device for each professional, limited per network address.
-- Both columns hold keyed hashes and are never returned by the API.
ALTER TABLE profile_reviews
  ADD COLUMN IF NOT EXISTS guest_device_hash TEXT,
  ADD COLUMN IF NOT EXISTS guest_ip_hash TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_profile_reviews_guest_device
  ON profile_reviews (target_subscription_id, guest_device_hash)
  WHERE guest_device_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_profile_reviews_guest_ip
  ON profile_reviews (guest_ip_hash, created_at)
  WHERE guest_ip_hash IS NOT NULL;
