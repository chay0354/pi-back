'use strict';

const crypto = require('crypto');

/**
 * Reviews from people without an account. The number of reviews sets a
 * professional's stars, so a device gets one review per professional (unique
 * index on target + guest_device_hash) and each network address is limited too.
 * Only keyed hashes are stored, never the device id or the address themselves.
 */
const GUEST_REVIEWER_NAME = 'אורח';
const MAX_PER_TARGET_PER_DAY = 3;
const MAX_PER_HOUR = 10;

const DEVICE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MESSAGES = {
  device: 'כדי לדרג בלי הרשמה צריך את הגרסה העדכנית. סגרו את האפליקציה ופתחו אותה שוב.',
  duplicate: 'כבר דירגת את הפרופיל הזה מהמכשיר הזה.',
  tooMany: 'נשלחו יותר מדי ביקורות מהרשת הזו. נסו שוב מאוחר יותר.',
  target: 'הפרופיל לא נמצא.',
};

function guestHash(kind, value) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICCE_ROLE_KEY || '';
  return crypto.createHmac('sha256', `guest-review:${key}`).update(`${kind}|${value}`).digest('hex');
}

/** Vercel overwrites x-forwarded-for, so a caller can't choose its own address there. */
function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.socket?.remoteAddress || 'unknown';
}

/** Returns {columns} to add to the review row, or {status, error} when it is refused. */
async function checkGuestReview(supabase, req, targetId) {
  const deviceId = String(req.body?.guest_device_id || '').trim().toLowerCase();
  if (!DEVICE_ID_RE.test(deviceId)) return { status: 400, error: MESSAGES.device };
  if (!DEVICE_ID_RE.test(targetId)) return { status: 404, error: MESSAGES.target };

  const deviceHash = guestHash('device', deviceId);
  const ipHash = guestHash('ip', clientIp(req));
  const since = ms => new Date(Date.now() - ms).toISOString();
  const countRows = () =>
    supabase.from('profile_reviews').select('id', { count: 'exact', head: true });

  const [target, sameDevice, sameTarget, lastHour] = await Promise.all([
    supabase.from('subscriptions').select('id').eq('id', targetId).maybeSingle(),
    countRows().eq('target_subscription_id', targetId).eq('guest_device_hash', deviceHash),
    countRows()
      .eq('target_subscription_id', targetId)
      .eq('guest_ip_hash', ipHash)
      .gte('created_at', since(24 * 60 * 60 * 1000)),
    countRows().eq('guest_ip_hash', ipHash).gte('created_at', since(60 * 60 * 1000)),
  ]);
  const failed = [target, sameDevice, sameTarget, lastHour].find(r => r.error);
  if (failed) throw new Error(failed.error.message || 'guest review check failed');

  if (!target.data) return { status: 404, error: MESSAGES.target };
  if (sameDevice.count > 0) return { status: 409, error: MESSAGES.duplicate };
  if (sameTarget.count >= MAX_PER_TARGET_PER_DAY || lastHour.count >= MAX_PER_HOUR) {
    return { status: 429, error: MESSAGES.tooMany };
  }
  return { columns: { guest_device_hash: deviceHash, guest_ip_hash: ipHash } };
}

/** Two quick taps can both pass the check; the unique index stops the second. */
function isDuplicateGuestReview(error) {
  return error?.code === '23505' && String(error.message || '').includes('guest_device');
}

module.exports = {
  GUEST_REVIEWER_NAME,
  DUPLICATE_GUEST_REVIEW_MESSAGE: MESSAGES.duplicate,
  checkGuestReview,
  isDuplicateGuestReview,
};
