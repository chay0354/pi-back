-- New-property alerts: the broker's match criteria (purpose, cities, rooms / price / area ranges).
-- Categories stay in property_alert_categories; property_email_alerts is the on/off switch.
-- Alerts arrive as Pi chat messages from "עדכון נכסים חדשים" (no email).
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS property_alert_criteria JSONB NOT NULL DEFAULT '{}'::jsonb;
COMMENT ON COLUMN subscriptions.property_alert_criteria IS 'New-property alert criteria: {purpose, cities[], roomsMin, roomsMax, priceMin, priceMax, areaMin, areaMax}.';
