-- Phone calls and Pi Chat opens from a listing or post.
-- Incremented by POST /api/listings/:id/contact.

ALTER TABLE ads
  ADD COLUMN IF NOT EXISTS contact_count INTEGER NOT NULL DEFAULT 0;
