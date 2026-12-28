require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const multer = require('multer');
const { Pool } = require('pg');
const { Resend } = require('resend');
const { registerPropertyAlertRoutes, notifyNewPropertyChat, findMatchingAdIds } = require('./propertyAlerts');
const { registerSupportTidioRoutes, tidioPublicKey } = require('./supportTidio');
const muxVideo = require('./muxVideo');
const { createAccountSafety } = require('./accountSafety');
const { createAccountLock } = require('./accountLock');
const { signupPlanFor, formatMonthlyPrice } = require('./signupPlans');
const { hasOffensiveText, CONTENT_BLOCKED_MESSAGE } = require('./contentFilter');
const {
  GUEST_REVIEWER_NAME,
  DUPLICATE_GUEST_REVIEW_MESSAGE,
  checkGuestReview,
  isDuplicateGuestReview,
} = require('./guestReviews');
const { demoStarRating } = require('./utils/demoStarRating');
const chatPush = require('./chatPush');
const twilioVirtualNumbers = require('./twilioVirtualNumbers');
const {
  buildPiAiListingSummary,
  sanitizePiAiPoolItem,
  PI_AI_POOL_MAX,
  buildPiAiSearchPrompt,
  inferPiAiQueryConstraints,
  listingFitsPiAiConstraints,
} = require('./utils/piAiListingSummary');

/** New Google AI keys (AQ… format) cannot use legacy model ids — try *-latest first. */
const GEMINI_MODELS_TO_TRY = [
  'gemini-flash-lite-latest',
  'gemini-flash-latest',
  'gemini-3-flash-preview',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
  'gemini-2.0-flash',
];

/** Pi AI search — same order as other Gemini calls so a working model is tried first.
 *  Starting with 2.5-flash 404s for ~8s each and the app times out as "Network request failed". */
const GEMINI_SEARCH_MODELS_TO_TRY = [
  'gemini-flash-lite-latest',
  'gemini-flash-latest',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
  'gemini-2.0-flash',
];

const B2B_SUBSCRIPTION_TYPES = new Set([
  'broker',
  'company',
  'business',
  'professional',
  'project_marketer',
]);
/**
 * משווק פרויקטים plans chosen by a marketing manager.
 * Seats are marketers who can join under the manager (`null` = the manager alone).
 * Listing caps count published projects for the whole office (`null` = unlimited).
 */
const MARKETER_SEAT_LIMIT_BY_PLAN = {single: null, team5: 5, team10: 10};
const MARKETER_LISTING_LIMIT_BY_PLAN = {single: 5, team5: 10, team10: null};
/**
 * מנוי לחברות plans — cap how many listings a company may keep published.
 * `null` = unlimited. Feed posts are never counted.
 */
const COMPANY_LISTING_LIMIT_BY_PLAN = {
  projects5: 5,
  projects10: 10,
  multi: null,
};
const MIN_PASSWORD_LENGTH = 8;
const DEFAULT_MONTHLY_LISTING_QUOTA = 65;
// Every account starts with 3 months of usage; coupons extend by 3/6/12 months.
const BASE_ACCESS_MONTHS = 3;
const ALLOWED_PROMO_BONUS_MONTHS = [3, 6, 12];

function normalizePromoCode(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
}

function addMonths(date, months) {
  const d = new Date(date);
  d.setMonth(d.getMonth() + months);
  return d;
}

/** Coupon time bonus, clamped to the supported tiers (3 / 6 / 12 months). */
function promoBonusMonths(promo) {
  const raw = Number(promo?.bonus_months);
  if (ALLOWED_PROMO_BONUS_MONTHS.includes(raw)) return raw;
  return ALLOWED_PROMO_BONUS_MONTHS[0];
}

function promoCodeIsCurrentlyValid(promo, now = new Date()) {
  if (!promo || !promo.is_active) return false;
  if (promo.valid_from) {
    const from = new Date(promo.valid_from);
    if (!Number.isNaN(from.getTime()) && from > now) return false;
  }
  if (promo.valid_until) {
    const until = new Date(promo.valid_until);
    if (!Number.isNaN(until.getTime()) && until < now) return false;
  }
  if (
    promo.max_redemptions != null &&
    Number(promo.redemption_count) >= Number(promo.max_redemptions)
  ) {
    return false;
  }
  return true;
}

async function findPromoCodeRow(codeNorm) {
  const { data: rows, error } = await supabase
    .from('promo_codes')
    .select('*')
    .eq('is_active', true);
  if (error) throw error;
  return (rows || []).find((r) => normalizePromoCode(r.code) === codeNorm) || null;
}

async function applyPromoCodeToSubscription(subscriptionId, codeRaw) {
  const codeNorm = normalizePromoCode(codeRaw);
  if (!codeNorm) {
    const err = new Error('יש להזין קוד קופון');
    err.statusCode = 400;
    throw err;
  }

  const { data: subscription, error: subErr } = await supabase
    .from('subscriptions')
    .select(
      'id, promo_code, max_published_listings, status, access_expires_at, subscription_type',
    )
    .eq('id', subscriptionId)
    .maybeSingle();

  if (subErr || !subscription) {
    const err = new Error('חשבון לא נמצא');
    err.statusCode = 404;
    throw err;
  }

  if (subscription.promo_code) {
    const err = new Error('כבר הופעל קופון לחשבון זה');
    err.statusCode = 400;
    throw err;
  }

  const promo = await findPromoCodeRow(codeNorm);
  if (!promo) {
    const err = new Error('קוד הקופון אינו תקף');
    err.statusCode = 404;
    throw err;
  }

  if (!promoCodeIsCurrentlyValid(promo)) {
    const err = new Error('קוד הקופון אינו פעיל או שפג תוקפו');
    err.statusCode = 400;
    throw err;
  }

  // A free-months coupon opens the account for that time only and then locks it, so
  // it is for a business that is signing up. Ids are public: on an open account it
  // would let anyone set a lock on someone else.
  const freeMonths = Number(promo.free_months) || 0;
  if (
    freeMonths &&
    (subscription.status !== 'pending_verification' ||
      !isB2BSubscriptionType(subscription.subscription_type))
  ) {
    const err = new Error('הקופון מיועד לפתיחת חשבון עסקי חדש');
    err.statusCode = 400;
    throw err;
  }

  // Other coupons extend the subscription period (base 3 months) by 3/6/12 months.
  // The 65-listing monthly quota stays untouched.
  const bonusMonths = freeMonths ? 0 : promoBonusMonths(promo);
  const updates = {
    promo_code: normalizePromoCode(promo.code),
    promo_bonus_months: bonusMonths,
    ...(freeMonths ? { free_months: freeMonths } : null),
  };
  // Verified accounts already have an expiry — extend it now. Pending
  // registrations get the bonus folded in at verification time.
  if (subscription.access_expires_at) {
    updates.access_expires_at = addMonths(
      subscription.access_expires_at,
      bonusMonths,
    ).toISOString();
  }

  const { data: updated, error: updErr } = await supabase
    .from('subscriptions')
    .update(updates)
    .eq('id', subscriptionId)
    .select('*')
    .single();

  if (updErr) {
    console.error('[applyPromoCodeToSubscription]', updErr.message);
    const err = new Error(updErr.message || 'Failed to apply promo code');
    err.statusCode = 500;
    throw err;
  }

  const nextCount = (Number(promo.redemption_count) || 0) + 1;
  const { error: promoUpdErr } = await supabase
    .from('promo_codes')
    .update({ redemption_count: nextCount })
    .eq('id', promo.id);

  if (promoUpdErr) {
    console.warn('[applyPromoCodeToSubscription] redemption_count:', promoUpdErr.message);
  }

  return {
    subscription: updated,
    promoCode: normalizePromoCode(promo.code),
    bonusMonths,
    freeMonths: freeMonths || null,
    totalMonths: freeMonths || BASE_ACCESS_MONTHS + bonusMonths,
    accessExpiresAt: updated.access_expires_at || null,
    maxPublishedListings:
      Number(updated.max_published_listings) || DEFAULT_MONTHLY_LISTING_QUOTA,
  };
}

function isB2BSubscriptionType(type) {
  return B2B_SUBSCRIPTION_TYPES.has(String(type || '').trim().toLowerCase());
}

/** Developer-company / business accounts: business_name is the display name and the logo is the avatar. */
function isCompanyLikeSubscriptionType(type) {
  const t = String(type || '').trim().toLowerCase();
  return t === 'company' || t === 'business' || t === 'project_marketer';
}

/** Broker + משווק פרויקטים — same listing/profile display rules as brokers. */
function isBrokerLikeSubscriptionType(type) {
  const t = String(type || '').trim().toLowerCase();
  return t === 'broker' || t === 'project_marketer';
}

function subscriptionDisplayNameFromRow(sub) {
  if (!sub) return null;
  const type = String(sub.subscription_type || '').toLowerCase();
  if (isCompanyLikeSubscriptionType(type)) {
    return sub.business_name || sub.name || sub.contact_person_name || null;
  }
  if (isBrokerLikeSubscriptionType(type)) {
    return (
      sub.broker_office_name ||
      sub.business_name ||
      sub.name ||
      sub.contact_person_name ||
      null
    );
  }
  return sub.name || sub.business_name || sub.contact_person_name || null;
}

// Every account type now uploads its own profile photo; the company logo is
// only an avatar fallback for rows created before that became mandatory.
function subscriptionAvatarUrlFromRow(sub) {
  if (!sub) return null;
  return sub.profile_picture_url || sub.company_logo_url || null;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

const EMAIL_ALREADY_REGISTERED_HE =
  'כתובת המייל כבר רשומה במערכת. התחבר עם המייל הקיים או השתמש במייל אחר.';

function normalizeSubscriptionEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function isValidSubscriptionEmail(emailNorm) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailNorm);
}

/** First subscription row for an email (any type / status). */
async function findSubscriptionByEmail(email) {
  const emailNorm = normalizeSubscriptionEmail(email);
  if (!isValidSubscriptionEmail(emailNorm)) return null;
  const {data, error} = await supabase
    .from('subscriptions')
    .select('id, email, subscription_type, status')
    .ilike('email', emailNorm)
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

async function assertEmailAvailableForRegistration(email) {
  const existing = await findSubscriptionByEmail(email);
  if (existing) {
    const err = new Error(EMAIL_ALREADY_REGISTERED_HE);
    err.statusCode = 409;
    err.code = 'EMAIL_ALREADY_EXISTS';
    throw err;
  }
}

function registrationEmailTakenResponse(res) {
  return res.status(409).json({
    success: false,
    error: EMAIL_ALREADY_REGISTERED_HE,
    code: 'EMAIL_ALREADY_EXISTS',
  });
}

/** Postgres unique_violation (e.g. subscriptions_email_unique_ci). */
function isUniqueEmailViolation(err) {
  if (!err) return false;
  if (err.code === '23505') return true;
  const msg = String(err.message || '');
  return /subscriptions_email_unique_ci|duplicate key.*email/i.test(msg);
}

function generateTemporaryPassword(length = 12) {
  const chars =
    'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += chars[bytes[i] % chars.length];
  }
  if (out.length < MIN_PASSWORD_LENGTH) {
    return generateTemporaryPassword(MIN_PASSWORD_LENGTH);
  }
  return out;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, expected] = parts;
  const actual = crypto.scryptSync(String(password), salt, 64).toString('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'));
  } catch {
    return false;
  }
}

async function persistSubscriptionPasswordHash(subscriptionId, passwordRaw) {
  const pwd = String(passwordRaw || '');
  if (pwd.length < MIN_PASSWORD_LENGTH) {
    const err = new Error(
      `הסיסמה חייבת להכיל לפחות ${MIN_PASSWORD_LENGTH} תווים`,
    );
    err.statusCode = 400;
    throw err;
  }
  const { error } = await supabase
    .from('subscriptions')
    .update({ password_hash: hashPassword(pwd) })
    .eq('id', subscriptionId);
  if (error) {
    console.error('[persistSubscriptionPasswordHash]', subscriptionId, error.message);
    const err = new Error(error.message || 'Failed to save password');
    err.statusCode = 500;
    throw err;
  }
}

/** Never expose password_hash or verification_code to clients. */
function sanitizeSubscriptionForClient(subscription) {
  if (!subscription || typeof subscription !== 'object') return subscription;
  const {
    password_hash: _ph,
    verification_code: _vc,
    free_months: _fm,
    payment_due_at: _pd,
    payment_request_sent_at: _pr,
    ...safe
  } = subscription;
  return safe;
}

const app = express();
const PORT = process.env.PORT || 3000;

/**
 * Reflect the request Origin on every response (localhost:8081, 8084, production, etc.).
 * Vary: Origin avoids CDN/proxy serving one port's ACAO header to another (common on Vercel).
 */
function applyReflectCors(req, res, next) {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Vary', 'Origin');
  res.setHeader(
    'Access-Control-Allow-Methods',
    'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
  );
  const requestedHeaders = req.headers['access-control-request-headers'];
  res.setHeader(
    'Access-Control-Allow-Headers',
    requestedHeaders ||
      'Content-Type, Authorization, Accept, X-Requested-With',
  );
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader(
    'Cache-Control',
    'no-store, no-cache, must-revalidate, private',
  );
  res.setHeader('Pragma', 'no-cache');
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  next();
}

app.set('etag', false);

app.use(applyReflectCors);
app.use(express.json({
  limit: '50mb',
  verify: (req, _res, buf) => {
    req.rawBody = buf ? buf.toString('utf8') : '';
  },
}));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use((err, req, res, next) => {
  if (err && err instanceof SyntaxError && 'body' in err) {
    console.error(`[JSON PARSE ERROR] ${req.method} ${req.originalUrl}`, {
      message: err.message,
      rawBodyPreview: String(req.rawBody || '').slice(0, 300),
    });
    return res.status(400).json({
      success: false,
      error:
        'Invalid JSON body. Send Content-Type: application/json with JSON.stringify payload (quoted keys and string values).',
    });
  }
  return next(err);
});

// Initialize Supabase client with longer timeout to reduce ConnectTimeoutError (e.g. 30s)
const FETCH_TIMEOUT_MS = Number(process.env.SUPABASE_FETCH_TIMEOUT_MS) || 30000;
const customFetch = (url, options = {}) => {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  return fetch(url, { ...options, signal: options.signal || controller.signal })
    .finally(() => clearTimeout(timeoutId));
};

const supabaseUrl = process.env.SUPABASE_URL || process.env.EXPO_PUBLIC_SUPABASE_URL;
// Support correct name and common typo (SUPABASE_SERVICCE_ROLE_KEY)
let supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICCE_ROLE_KEY;

// Check if service role key is set and not a placeholder
if (!supabaseKey || supabaseKey.includes('YOUR_SERVICE_ROLE_KEY_HERE')) {
  console.warn('⚠️  WARNING: SUPABASE_SERVICE_ROLE_KEY not set or is a placeholder.');
  console.warn('⚠️  Using anon key as fallback. Some operations may fail.');
  console.warn('⚠️  Please set service_role key in .env from Supabase Dashboard > Settings > API');
  console.warn('⚠️  Broker search (/api/brokers/search) often returns empty with anon + RLS — use service role or set DATABASE_URL for direct Postgres.');
  supabaseKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;
}

const supabase = createClient(supabaseUrl, supabaseKey, { global: { fetch: customFetch } });
const { buildAdRecordFromListingBody } = require('./listingAdRecord');

app.use(twilioVirtualNumbers.WEBHOOK_PREFIX, twilioVirtualNumbers.createVoiceWebhookRouter({ supabase }));

/**
 * The virtual number always forwards to the office number (brokers have none, so their
 * direct phone). No-op until Twilio is configured; the placeholder number stays as-is.
 */
async function syncVirtualNumberForwarding(subscription) {
  if (!subscription?.id || !twilioVirtualNumbers.isEnabled()) return;
  const type = String(subscription.subscription_type || '').toLowerCase();
  if (!isB2BSubscriptionType(type)) return;
  const target =
    (subscription.office_phone && String(subscription.office_phone).trim()) ||
    (type === 'broker' && subscription.phone && String(subscription.phone).trim()) ||
    '';
  if (!target) return;
  try {
    const assignment = await twilioVirtualNumbers.assignVirtualNumber(supabase, {
      subscriptionId: subscription.id,
      targetPhone: target,
      phoneKind: 'office',
    });
    if (assignment?.phone_e164 && assignment.phone_e164 !== subscription.virtual_phone) {
      await supabase
        .from('subscriptions')
        .update({ virtual_phone: assignment.phone_e164 })
        .eq('id', subscription.id);
      subscription.virtual_phone = assignment.phone_e164;
    }
  } catch (err) {
    console.error('[twilio] virtual number sync failed', subscription.id, err.message);
  }
}

/** Direct Postgres for broker search when REST/RLS returns no rows (set DATABASE_URL from Supabase → Settings → Database). */
let brokerSearchPgPool = null;
let brokerSearchPgInited = false;
function getBrokerSearchPgPool() {
  if (brokerSearchPgInited) return brokerSearchPgPool;
  brokerSearchPgInited = true;
  const conn = process.env.DATABASE_URL || process.env.SUPABASE_DB_URL || process.env.POSTGRES_URL;
  if (!conn || !String(conn).trim()) return null;
  try {
    brokerSearchPgPool = new Pool({
      connectionString: String(conn).trim(),
      max: 4,
      ssl: String(conn).includes('supabase.co') ? { rejectUnauthorized: false } : undefined,
    });
    console.log('Broker search: DATABASE_URL set — using direct Postgres (bypasses PostgREST/RLS).');
  } catch (e) {
    console.error('Broker search: failed to create Postgres pool:', e.message);
    brokerSearchPgPool = null;
  }
  return brokerSearchPgPool;
}

// Initialize Resend for email sending (optional - can use other services)
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;

// Configure multer for file uploads (in-memory storage)
const upload = multer({ storage: multer.memoryStorage() });

const CHAT_MEDIA_TYPES = new Set(['image', 'audio', 'file', 'video']);

function normalizeChatMediaType(raw) {
  const t = raw != null ? String(raw).trim().toLowerCase() : '';
  return CHAT_MEDIA_TYPES.has(t) ? t : '';
}

function isAllowedChatUploadMime(mime) {
  const m = (mime || '').toLowerCase();
  if (m.startsWith('image/') || m.startsWith('audio/') || m.startsWith('video/')) return true;
  if (m.startsWith('text/')) return true;
  if (m === 'application/pdf') return true;
  if (
    m.includes('word') ||
    m.includes('excel') ||
    m.includes('spreadsheet') ||
    m.includes('powerpoint') ||
    m.includes('presentation') ||
    m.includes('zip') ||
    m.includes('json') ||
    m.includes('csv')
  ) {
    return true;
  }
  // iOS document picker often reports generic octet-stream.
  return m === 'application/octet-stream';
}

// Helper function to send verification email
const sendVerificationEmail = async (email, verificationCode, subscriptionType) => {
  const typeNames = {
    broker: 'מתווכים',
    company: 'חברות',
    professional: 'בעלי מקצוע'
  };
  
  const typeName = typeNames[subscriptionType] || 'עסקיים';
  
  // Try Resend first (if configured)
  if (resend) {
    try {
      await resend.emails.send({
        from: process.env.EMAIL_FROM || 'onboarding@resend.dev', // Use Resend test domain if not configured
        to: email,
        subject: `קוד אימות - חשבון ${typeName}`,
        html: `
          <div dir="rtl" style="font-family: Arial, sans-serif; text-align: right;">
            <h2>שלום,</h2>
            <p>תודה על פתיחת חשבון ${typeName}.</p>
            <p>קוד האימות שלך הוא:</p>
            <div style="background-color: #f0f0f0; padding: 20px; text-align: center; font-size: 32px; font-weight: bold; margin: 20px 0; border-radius: 8px;">
              ${verificationCode}
            </div>
            <p>קוד זה תקף ל-15 דקות.</p>
            <p>אם לא ביקשת קוד זה, אנא התעלם מהמייל.</p>
            <p>בברכה,<br>צוות PI</p>
          </div>
        `,
      });
      console.log(`✅ Verification email sent to ${email} via Resend`);
      return true;
    } catch (error) {
      console.error('❌ Error sending email via Resend:', error);
      // Fall through to console log
    }
  }
  
  // Fallback: log to console (for development)
  console.log(`\n📧 === VERIFICATION EMAIL ===`);
  console.log(`To: ${email}`);
  console.log(`Subject: קוד אימות - חשבון ${typeName}`);
  console.log(`Code: ${verificationCode}`);
  console.log(`==========================\n`);
  return false;
};

/** Send login password after forgot-password (stored as hash only — email contains new password). */
const sendPasswordRecoveryEmail = async (email, passwordPlain, subscriptionType) => {
  const typeNames = { broker: 'מתווכים', company: 'חברות', professional: 'בעלי מקצוע' };
  const typeName = typeNames[subscriptionType] || 'עסקיים';
  const safePassword = String(passwordPlain || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const html = `
    <div dir="rtl" style="font-family: Arial, sans-serif; text-align: right;">
      <h2>שלום,</h2>
      <p>ביקשת לקבל את הסיסמה לחשבון ${typeName} שלך ב-PI.</p>
      <p><strong>הסיסמה שלך לכניסה למערכת:</strong></p>
      <div style="background-color: #f0f0f0; padding: 20px; text-align: center; font-size: 22px; font-weight: bold; margin: 20px 0; border-radius: 8px; letter-spacing: 1px;">
        ${safePassword}
      </div>
      <p>מומלץ להחליף סיסמה לאחר ההתחברות. אם לא ביקשת מייל זה, אנא התעלם ופנה לתמיכה.</p>
      <p>בברכה,<br>צוות PI</p>
    </div>
  `;
  if (resend) {
    try {
      await resend.emails.send({
        from: process.env.EMAIL_FROM || 'onboarding@resend.dev',
        to: email,
        subject: 'הסיסמה שלך – PI',
        html,
      });
      console.log(`✅ Password recovery email sent to ${email}`);
      return true;
    } catch (error) {
      console.error('❌ Error sending password recovery email:', error);
    }
  }
  console.log(
    `\n📧 === PASSWORD RECOVERY EMAIL ===\nTo: ${email}\nPassword: ${passwordPlain}\n==========================\n`,
  );
  return false;
};

// Health check endpoint (includes auth route flag for deploy verification)
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    message: 'Server is running',
    authRoutes: true,
    agencyReplacementRoutes: true,
    supportTidio: Boolean(tidioPublicKey()),
  });
});

// ==================== AI SMART INFO (Gemini) ====================
function buildSmartInfoPrompt(topic, topicLabel, address) {
  const addr = (address && String(address).trim()) || '';
  const area = addr || 'ישראל';
  const label = (topicLabel && String(topicLabel).trim()) || (topic && String(topic)) || 'נושא';
  const topicKey = String(topic || '').trim().toLowerCase();

  if (topicKey === 'pests' || topicKey === 'nuisances') {
    return `You are a helpful real-estate assistant for Israel. Answer in Hebrew only, in 2-4 short sentences.
The user asks about "מטרדים" (environmental nuisances and disturbances) near: ${area}.
Describe realistic nuisances someone might experience when living there — for example: nearby construction or renovation, road/street works, heavy traffic noise, train or light-rail lines and stations, bus terminals, airports or flight paths, industrial/commercial noise, nightlife venues, garbage collection, or other urban disturbances.
Do NOT write about insects, pests, rodents, or bug infestations unless explicitly relevant to sanitation (prefer to skip entirely).
If you are unsure about a specific nuisance at this exact address, speak generally about what is typical for that city/neighborhood type and note uncertainty briefly.
No preamble.`;
  }

  return `You are a helpful real-estate assistant. Answer in Hebrew only, in 2-4 short sentences.
Question: What can you tell me about "${label}" (${topic || label}) for the address/area: ${area}?
Give practical, factual info relevant to someone considering a property there. No preamble.`;
}

// POST /api/ai/smart-info - body: { topic, topicLabel, address }
// Returns short Hebrew answer about the topic for the given address.
app.post('/api/ai/smart-info', async (req, res) => {
  try {
    const { topic, topicLabel, address } = req.body || {};
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(503).json({ success: false, error: 'AI not configured', text: 'שירות המידע החכם לא מוגדר.' });
    }
    const prompt = buildSmartInfoPrompt(topic, topicLabel, address);
    // Use 2.5-flash-lite for better free-tier quota (15 RPM, 1000 RPD); fallback to 2.5-flash
    const modelsToTry = GEMINI_MODELS_TO_TRY;
    let lastError = null;
    let response = null;
    let triedUrl = '';
    for (const model of modelsToTry) {
      triedUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      response = await fetch(triedUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: 256, temperature: 0.4 }
        })
      });
      if (response.ok) break;
      lastError = await response.text();
      if (response.status === 429) continue; // per-model quota — try next model
      if (response.status === 404) continue; // try next model
      break;
    }
    if (!response.ok) {
      const errText = lastError != null ? lastError : (await response.text());
      console.error('Gemini API error:', response.status, errText);
      if (response.status === 429) {
        return res.status(429).json({
          success: false,
          error: 'quota_exceeded',
          text: 'המכסה היומית של שירות המידע החכם הותשתה. נסה שוב מחר או בדוק את המכסות ב-Google AI Studio.'
        });
      }
      if (response.status === 404) {
        return res.status(502).json({ success: false, error: 'model_not_found', text: 'מודל AI לא זמין. נסה שוב מאוחר יותר.' });
      }
      return res.status(502).json({ success: false, error: 'AI request failed', text: 'לא ניתן לקבל מידע כרגע. נסה שוב מאוחר יותר.' });
    }
    const data = await response.json();
    const textPart = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    const text = (textPart && String(textPart).trim()) || 'לא התקבל מידע.';
    return res.json({ success: true, text });
  } catch (err) {
    console.error('POST /api/ai/smart-info:', err);
    return res.status(500).json({ success: false, error: err.message, text: 'שגיאה בקבלת מידע. נסה שוב.' });
  }
});

// ==================== PI AI SEARCH (Gemini) ====================
// POST /api/ai/pi-search - body: { query, listings: [{ id, ...compact fields }] }
// Gemini ranks the candidate listings against the free-text (Hebrew) query and
// returns { success, ids } — listing ids ordered best-match first. The client
// keeps its keyword ranking as a fallback when this endpoint is unavailable.
app.post('/api/ai/pi-search', async (req, res) => {
  try {
    const { query, listings } = req.body || {};
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(503).json({ success: false, error: 'AI not configured' });
    }
    const q = (query && String(query).trim()) || '';
    if (!q) {
      return res.status(400).json({ success: false, error: 'missing query' });
    }
    const clip = (v, n) => (v == null ? '' : String(v).slice(0, n));
    const raw = (Array.isArray(listings) ? listings : []).filter(
      l => l && l.id != null,
    );
    const partners = raw.filter(l => String(l.category) === '3');
    const rest = raw.filter(l => String(l.category) !== '3');
    const pool = [...partners, ...rest]
      .slice(0, PI_AI_POOL_MAX)
      .map(l => {
        const built = buildPiAiListingSummary(l);
        return built ? sanitizePiAiPoolItem(built) : null;
      })
      .filter(Boolean);
    if (!pool.length) {
      return res.json({ success: true, ids: [] });
    }

    const prompt = buildPiAiSearchPrompt(q, pool);
    const constraints = inferPiAiQueryConstraints(q);

    const modelsToTry = GEMINI_SEARCH_MODELS_TO_TRY;
    let lastError = null;
    let response = null;
    let usedModel = null;
    for (const model of modelsToTry) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            maxOutputTokens: 4096,
            temperature: 0,
            responseMimeType: 'application/json',
            responseSchema: {
              type: 'OBJECT',
              properties: { ids: { type: 'ARRAY', items: { type: 'STRING' } } },
              required: ['ids']
            }
          }
        })
      });
      if (response.ok) {
        usedModel = model;
        break;
      }
      lastError = await response.text();
      if (
        response.status === 429 ||
        response.status === 503 ||
        response.status === 404
      ) {
        continue;
      }
      break;
    }
    if (!response.ok) {
      console.error('Gemini pi-search error:', response.status, lastError);
      const status =
        response.status === 429 || response.status === 503 ? 429 : 502;
      return res.status(status).json({
        success: false,
        error:
          response.status === 429 || response.status === 503
            ? 'quota_exceeded'
            : 'AI request failed'
      });
    }
    const data = await response.json();
    const textPart = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    let ids = [];
    try {
      const cleaned = String(textPart || '')
        .replace(/^```(?:json)?/i, '')
        .replace(/```$/, '')
        .trim();
      const parsed = JSON.parse(cleaned);
      if (Array.isArray(parsed?.ids)) {
        ids = parsed.ids;
      } else if (Array.isArray(parsed)) {
        ids = parsed;
      }
    } catch (parseErr) {
      console.error('Gemini pi-search: unparseable response:', textPart);
      return res.status(502).json({ success: false, error: 'AI returned invalid response' });
    }
    const validIds = new Set(pool.map(l => String(l.id)));
    const byId = new Map(pool.map(l => [String(l.id), l]));
    const seen = new Set();
    const ranked = [];
    for (const id of ids) {
      const key = String(id);
      if (!validIds.has(key) || seen.has(key)) continue;
      if (!listingFitsPiAiConstraints(byId.get(key), constraints)) continue;
      seen.add(key);
      ranked.push(key);
      if (ranked.length >= 20) break;
    }
    // Client already narrowed by rooms / area / floor / price / type. If Gemini
    // returns nothing, keep those constraint-matching ads instead of an empty
    // result.
    const hasHardNumbers =
      !!constraints &&
      (constraints.rooms != null ||
        constraints.area != null ||
        constraints.floor != null ||
        constraints.price != null ||
        constraints.amenities != null);
    if (!ranked.length && hasHardNumbers) {
      for (const item of pool) {
        const key = String(item.id);
        if (seen.has(key)) continue;
        if (!listingFitsPiAiConstraints(item, constraints)) continue;
        seen.add(key);
        ranked.push(key);
        if (ranked.length >= 20) break;
      }
    }
    return res.json({ success: true, ids: ranked, source: 'gemini', model: usedModel });
  } catch (err) {
    console.error('POST /api/ai/pi-search:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== DISTANCE (Gemini) ====================
async function callGeminiJsonPrompt(prompt, maxOutputTokens = 512) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return { ok: false, status: 503, error: 'AI not configured' };
  }
  const modelsToTry = GEMINI_MODELS_TO_TRY;
  let lastError = null;
  let response = null;
  for (const model of modelsToTry) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          maxOutputTokens,
          temperature: 0.1,
          responseMimeType: 'application/json',
        },
      }),
    });
    if (response.ok) break;
    lastError = await response.text();
    if (response.status === 429) continue;
    if (response.status === 404) continue;
    break;
  }
  if (!response?.ok) {
    return {
      ok: false,
      status: response?.status === 429 ? 429 : 502,
      error: response?.status === 429 ? 'quota_exceeded' : 'AI request failed',
      detail: lastError,
    };
  }
  const data = await response.json();
  const textPart = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  return { ok: true, textPart: String(textPart || '').trim() };
}

function parseGeminiJsonText(textPart) {
  const cleaned = String(textPart || '')
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/, '')
    .trim();
  return JSON.parse(cleaned);
}

function normalizeDistanceKm(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 10) / 10;
}

async function geocodeAddressForDistance(address) {
  const raw = String(address || '').trim();
  if (!raw) return null;
  const parts = raw.split(',').map(s => s.trim()).filter(Boolean);
  let url;
  if (parts.length >= 2) {
    const city = parts[parts.length - 1];
    const streetPart = parts
      .slice(0, -1)
      .join(', ')
      .replace(/^רחוב\s+/u, '')
      .replace(/^שדרות\s+/u, '')
      .trim();
    const houseMatch = streetPart.match(/(\d+)/u);
    const houseNum = houseMatch ? houseMatch[1] : null;
    const streetName = streetPart.replace(/\d+/gu, '').trim();
    if (streetName && city && houseNum) {
      const params = new URLSearchParams({
        format: 'json',
        limit: '1',
        street: `${houseNum} ${streetName}`,
        city,
        country: 'Israel',
      });
      url = `https://nominatim.openstreetmap.org/search?${params.toString()}`;
    }
  }
  if (!url) {
    const q = /israel/i.test(raw) || raw.includes('ישראל') ? raw : `${raw}, Israel`;
    url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`;
  }
  const res = await fetch(url, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'Pi2701App/1.0 (real-estate; contact@pi2701.com)',
      'Accept-Language': 'he,en',
    },
  });
  if (!res.ok) return null;
  const data = await res.json();
  const first = Array.isArray(data) ? data[0] : null;
  const latitude = Number(first?.lat);
  const longitude = Number(first?.lon);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  return { latitude, longitude };
}

function haversineDistanceKmServer(a, b) {
  const lat1 = Number(a?.latitude);
  const lon1 = Number(a?.longitude);
  const lat2 = Number(b?.latitude);
  const lon2 = Number(b?.longitude);
  if (![lat1, lon1, lat2, lon2].every(Number.isFinite)) return null;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const s1 = Math.sin(dLat / 2);
  const s2 = Math.sin(dLon / 2);
  const h =
    s1 * s1 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * s2 * s2;
  return normalizeDistanceKm(6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h)));
}

/** The phone's location stays on our server: distances are computed here, not by an AI service. */
// POST /api/ai/distance - body: { origin: { latitude, longitude }, destinationAddress }
app.post('/api/ai/distance', async (req, res) => {
  try {
    const { origin, destinationAddress } = req.body || {};
    const lat = Number(origin?.latitude);
    const lon = Number(origin?.longitude);
    const dest = String(destinationAddress || '').trim();
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !dest) {
      return res.status(400).json({
        success: false,
        error: 'missing origin or destinationAddress',
      });
    }

    const destinationCoords = await geocodeAddressForDistance(dest);
    if (!destinationCoords) {
      return res.status(502).json({
        success: false,
        error: 'Could not geocode destination address',
      });
    }

    const distanceKm = haversineDistanceKmServer(
      { latitude: lat, longitude: lon },
      destinationCoords,
    );
    if (distanceKm == null) {
      return res.status(502).json({ success: false, error: 'Could not compute distance' });
    }

    return res.json({
      success: true,
      distanceKm,
      origin: { latitude: lat, longitude: lon },
      destinationAddress: dest,
      destinationCoords,
      source: 'haversine',
    });
  } catch (err) {
    console.error('POST /api/ai/distance:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/ai/distance-batch - body: { origin, destinations: [{ key, address }] }
app.post('/api/ai/distance-batch', async (req, res) => {
  try {
    const { origin, destinations } = req.body || {};
    const lat = Number(origin?.latitude);
    const lon = Number(origin?.longitude);
    const destList = (Array.isArray(destinations) ? destinations : [])
      .map(d => ({
        key: String(d?.key || '').trim(),
        address: String(d?.address || '').trim(),
      }))
      .filter(d => d.key && d.address)
      .slice(0, 40);

    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !destList.length) {
      return res.status(400).json({
        success: false,
        error: 'missing origin or destinations',
      });
    }

    const resolved = [];
    for (const item of destList) {
      const coords = await geocodeAddressForDistance(item.address);
      if (coords) {
        resolved.push({ ...item, latitude: coords.latitude, longitude: coords.longitude });
      }
    }

    if (!resolved.length) {
      return res.status(502).json({ success: false, error: 'Could not geocode destinations' });
    }

    const out = {};
    for (const item of resolved) {
      const distanceKm = haversineDistanceKmServer(
        { latitude: lat, longitude: lon },
        { latitude: item.latitude, longitude: item.longitude },
      );
      if (distanceKm != null) out[item.key] = distanceKm;
    }

    return res.json({
      success: true,
      distances: out,
      origin: { latitude: lat, longitude: lon },
      source: 'haversine',
    });
  } catch (err) {
    console.error('POST /api/ai/distance-batch:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Test-only skip verify. Off unless ALLOW_SKIP_EMAIL_VERIFICATION=1 (local development).
 */
function allowSkipEmailVerificationTest() {
  const v = String(process.env.ALLOW_SKIP_EMAIL_VERIFICATION || '')
    .trim()
    .toLowerCase();
  return v === 'true' || v === '1' || v === 'yes' || v === 'on';
}

/** Assign subscriber number and mark subscription verified (shared by /verify and test skip). */
async function finalizeSubscriptionVerification(subscription) {
  const { data: fresh, error: freshErr } = await supabase
    .from('subscriptions')
    .select(
      'id, subscription_type, password_hash, promo_bonus_months, free_months, access_expires_at',
    )
    .eq('id', subscription.id)
    .single();
  if (freshErr || !fresh) {
    const err = new Error('Subscription not found');
    err.statusCode = 404;
    throw err;
  }
  if (
    isB2BSubscriptionType(fresh.subscription_type) &&
    !fresh.password_hash
  ) {
    const err = new Error('יש להגדיר סיסמה לפני אימות המייל');
    err.statusCode = 400;
    throw err;
  }

  let subscriberNumber;
  let isUnique = false;
  let attempts = 0;
  const maxAttempts = 10;

  while (!isUnique && attempts < maxAttempts) {
    subscriberNumber = Math.floor(100000000 + Math.random() * 900000000).toString();
    const { data: existing } = await supabase
      .from('subscriptions')
      .select('id')
      .eq('subscriber_number', subscriberNumber)
      .single();

    if (!existing) {
      isUnique = true;
    }
    attempts++;
  }

  if (!isUnique) {
    subscriberNumber = (Date.now() % 900000000 + 100000000).toString();
    console.warn(
      'Could not generate unique subscriber number, using timestamp-based:',
      subscriberNumber,
    );
  }

  console.log('Generated subscriber number:', subscriberNumber);

  // Access window: base 3 months from verification + any coupon bonus
  // (3/6/12 months) redeemed during registration. A free-months coupon sets the
  // whole window, and the account locks when it ends.
  const verifiedAt = new Date();
  const freeMonths = Number(fresh.free_months) || 0;
  const totalAccessMonths =
    freeMonths || BASE_ACCESS_MONTHS + (Number(fresh.promo_bonus_months) || 0);

  const { data: updatedSubscription, error: updateError } = await supabase
    .from('subscriptions')
    .update({
      status: 'verified',
      subscriber_number: subscriberNumber,
      verified_at: verifiedAt.toISOString(),
      access_expires_at:
        fresh.access_expires_at ||
        addMonths(verifiedAt, totalAccessMonths).toISOString(),
      ...(freeMonths
        ? { payment_due_at: addMonths(verifiedAt, freeMonths).toISOString() }
        : null),
    })
    .eq('id', subscription.id)
    .select()
    .single();

  if (updateError) {
    const err = new Error('Failed to verify subscription');
    err.statusCode = 500;
    throw err;
  }

  // Mirror profile intro video into stories (24h) once the account goes live.
  // Signup only stores video_url; the client no longer creates this row.
  try {
    const subType = String(
      updatedSubscription.subscription_type || fresh.subscription_type || '',
    ).toLowerCase();
    const videoUrl = normalizeMediaUrl(updatedSubscription.video_url);
    if (
      videoUrl &&
      (subType === 'broker' || subType === 'professional')
    ) {
      await ensureProfileVideoStory(
        supabase,
        updatedSubscription.id,
        videoUrl,
      );
    }
  } catch (storyErr) {
    console.error(
      '[finalizeSubscriptionVerification] profile video story:',
      storyErr?.message || storyErr,
    );
  }

  return { updatedSubscription, subscriberNumber };
}

// ---------------------------------------------------------------------------
// Second sign-up step for business accounts. After the emailed code is checked
// the account stays 'pending_verification' with verified_at set, and a second
// email carries a link. Only opening that link lets the account in.
// The link is a plain confirmation for now; a payment page may replace it later.
// Until SIGNUP_COMPLETION_FOR_ALL=1 only an app that asks for the step (completionStep)
// gets it, so sign-ups from the website and from older apps keep opening right away.
// ---------------------------------------------------------------------------
const COMPLETION_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const COMPLETION_RESEND_WAIT_MS = 60 * 1000;
const COMPLETION_HOLD_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const COMPLETION_MESSAGE_HE = 'נשלח אליכם מייל להמשך התהליך';
const PUBLIC_API_URL = (
  process.env.PUBLIC_API_URL || 'https://pi-back.vercel.app'
).replace(/\/+$/, '');

function wantsCompletionStep(req) {
  return process.env.SIGNUP_COMPLETION_FOR_ALL === '1' || req.body?.completionStep === true;
}

/**
 * Addresses (SIGNUP_SKIP_EMAIL_CHECK, comma separated) that may sign up without proving
 * the email: any code is accepted and there is no second email. Sign-up only: login and
 * password reset don't look at this list.
 */
function skipsSignupEmailCheck(email) {
  const emailNorm = String(email || '').trim().toLowerCase();
  return (
    emailNorm !== '' &&
    String(process.env.SIGNUP_SKIP_EMAIL_CHECK || '')
      .split(',')
      .some((entry) => entry.trim().toLowerCase() === emailNorm)
  );
}

function isAwaitingCompletion(subscription) {
  return Boolean(
    subscription &&
      subscription.status === 'pending_verification' &&
      subscription.verified_at,
  );
}

// Two kinds of token, signed with different keys so one can't be used as the other:
// 'completion' is the emailed link, 'hold' stays on the phone that signed up and lets
// it find out that the link was opened and enter the account.
function completionSignature(kind, subscriptionId, exp) {
  const key = crypto
    .createHash('sha256')
    .update(`signup-${kind}:${process.env.REGULAR_EMAIL_CODE_SECRET || supabaseKey || ''}`)
    .digest();
  return crypto.createHmac('sha256', key).update(`${subscriptionId}|${exp}`).digest('hex');
}

function createCompletionToken(kind, subscriptionId) {
  const exp =
    Date.now() + (kind === 'hold' ? COMPLETION_HOLD_TTL_MS : COMPLETION_LINK_TTL_MS);
  return `${subscriptionId}.${exp}.${completionSignature(kind, subscriptionId, exp)}`;
}

/** Returns {subscriptionId, expired}, or null when the token is not ours. */
function readCompletionToken(kind, token) {
  const [subscriptionId, exp, signature] = String(token || '').split('.');
  if (!subscriptionId || !/^\d+$/.test(exp || '') || !signature) return null;
  const expected = Buffer.from(completionSignature(kind, subscriptionId, exp));
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return null;
  }
  return { subscriptionId, expired: Number(exp) < Date.now() };
}

// This email will carry the payment link, so it comes from finance and not from EMAIL_FROM.
const COMPLETION_EMAIL_FROM = process.env.COMPLETION_EMAIL_FROM || 'PI <finance@pi2701.com>';

/** Sends an email from finance, or from the regular address when that is refused. */
async function sendFinanceEmail(message) {
  if (!resend) {
    console.log(`\n📧 === FINANCE EMAIL ===\nTo: ${message.to}\nSubject: ${message.subject}\n`);
    return true;
  }
  try {
    let { error } = await resend.emails.send({ from: COMPLETION_EMAIL_FROM, ...message });
    if (error) {
      // Resend refuses a sender whose domain isn't verified. The person is stuck
      // without this email, so send it from the regular address.
      console.error('❌ Email refused from the finance sender:', error.message || error);
      ({ error } = await resend.emails.send({
        from: process.env.EMAIL_FROM || 'onboarding@resend.dev',
        ...message,
      }));
    }
    if (error) {
      console.error('❌ Error sending finance email:', error.message || error);
      return false;
    }
    return true;
  } catch (error) {
    console.error('❌ Error sending finance email:', error?.message || error);
    return false;
  }
}

const accountLock = createAccountLock({ supabase, sendFinanceEmail });
accountLock.registerRoutes(app);

/** What the payment will be for. Nothing is charged yet, and the email says so. */
function completionPlanHtml(subscription) {
  const plan = signupPlanFor(subscription);
  if (!plan) return '';
  const freeMonths = Number(subscription.free_months) || 0;
  if (freeMonths) {
    return `
          <div style="background-color: #f6f4ee; border-radius: 12px; padding: 14px 18px; margin: 20px 0;">
            <p style="margin: 0 0 6px;"><strong>המנוי:</strong> ${plan.name}</p>
            <p style="margin: 0 0 6px;"><strong>${freeMonths} החודשים הראשונים:</strong> חינם, בלי כרטיס אשראי</p>
            <p style="margin: 0 0 6px;"><strong>אחר כך:</strong> ${formatMonthlyPrice(plan)}</p>
            <p style="margin: 0; color: #666666; font-size: 13px;">בסוף התקופה החינמית לא יתבצע חיוב. החשבון יינעל עד לתשלום.</p>
          </div>`;
  }
  return `
          <div style="background-color: #f6f4ee; border-radius: 12px; padding: 14px 18px; margin: 20px 0;">
            <p style="margin: 0 0 6px;"><strong>התשלום עבור:</strong> ${plan.name}</p>
            <p style="margin: 0 0 6px;"><strong>מחיר:</strong> ${formatMonthlyPrice(plan)}</p>
            <p style="margin: 0; color: #666666; font-size: 13px;">בשלב זה לא מתבצע חיוב.</p>
          </div>`;
}

async function sendCompletionEmail(subscription) {
  const { email } = subscription;
  const link = `${PUBLIC_API_URL}/api/subscription/complete?token=${createCompletionToken('completion', subscription.id)}`;
  if (!resend) {
    console.log(`\n📧 === COMPLETION EMAIL ===\nTo: ${email}\nLink: ${link}\n==========================\n`);
    return true;
  }
  return sendFinanceEmail({
    to: email,
    subject: 'להמשך ההרשמה ל-PI',
    html: `
      <div dir="rtl" style="font-family: Arial, sans-serif; text-align: right;">
        <h2>שלום,</h2>
        <p>המייל שלכם אומת. כדי להמשיך בתהליך ולפתוח את החשבון, לחצו על הכפתור.</p>${completionPlanHtml(subscription)}
        <p style="text-align: center; margin: 28px 0;">
          <a href="${link}" style="background-color: #F7C63A; color: #1e1d27; padding: 14px 32px; border-radius: 999px; font-size: 18px; font-weight: bold; text-decoration: none; display: inline-block;">אישור ופתיחת החשבון</a>
        </p>
        <p>הקישור תקף ל-7 ימים.</p>
        <p>אם לא נרשמתם ל-PI, אפשר להתעלם מהמייל.</p>
        <p>בברכה,<br>צוות PI</p>
      </div>
    `,
  });
}

/**
 * Sends the completion email, at most once a minute per account. While an account
 * waits for completion it has no code, so verification_code_expires_at holds the
 * time of the last send.
 */
async function requestSignupCompletion(subscription) {
  const lastSentRaw = isAwaitingCompletion(subscription)
    ? subscription.verification_code_expires_at
    : null;
  if (lastSentRaw) {
    const raw = String(lastSentRaw);
    const lastSent = new Date(/(Z|[+-]\d{2}:?\d{2})$/.test(raw) ? raw : `${raw}Z`).getTime();
    if (Date.now() - lastSent < COMPLETION_RESEND_WAIT_MS) return true;
  }
  const sent = await sendCompletionEmail(subscription);
  const { error } = await supabase
    .from('subscriptions')
    .update({
      verified_at: subscription.verified_at || new Date().toISOString(),
      verification_code: null,
      verification_code_expires_at: sent ? new Date().toISOString() : null,
    })
    .eq('id', subscription.id)
    .eq('status', 'pending_verification');
  if (error) {
    const err = new Error('Failed to save the verification');
    err.statusCode = 500;
    throw err;
  }
  return sent;
}

/**
 * Not a success reply on purpose: apps already installed show the text and stay out.
 * proven: the caller showed the emailed code or the password, so it may hold the token.
 */
function completionRequiredResponse(res, subscription, sent, proven = false) {
  return res.status(403).json({
    success: false,
    code: 'COMPLETION_REQUIRED',
    subscriptionId: subscription.id,
    emailSent: sent,
    ...(proven
      ? {
          holdToken: createCompletionToken('hold', subscription.id),
          email: subscription.email,
        }
      : {}),
    error: sent
      ? COMPLETION_MESSAGE_HE
      : 'לא הצלחנו לשלוח את המייל להמשך התהליך. אפשר לנסות שוב בעוד דקה.',
  });
}

function completionPageHtml(title, text) {
  return `<!DOCTYPE html>
<html lang="he" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title}</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#1e1d27;color:#fff;font-family:Rubik,Arial,sans-serif;text-align:center}
main{max-width:360px;padding:32px 24px}
h1{font-size:26px;margin:0 0 12px}
p{font-size:17px;line-height:1.6;margin:0 0 28px;color:rgba(255,255,255,.8)}
a{display:inline-block;background:#F7C63A;color:#1e1d27;padding:14px 36px;border-radius:999px;font-size:18px;font-weight:bold;text-decoration:none}
</style>
</head>
<body><main><h1>${title}</h1><p>${text}</p><a href="${PHONE_SITE_URL}">לאתר PI</a></main></body>
</html>`;
}

// ==================== SUBSCRIPTION ENDPOINTS ====================

const subscriptionSubmitUpload = upload.fields([
  { name: 'profilePicture', maxCount: 1 },
  { name: 'additionalImages', maxCount: 10 },
  { name: 'companyLogo', maxCount: 1 },
  { name: 'video', maxCount: 1 },
]);

/** JSON submits skip multer (Android app sends application/json when there are no file parts). */
function subscriptionSubmitParser(req, res, next) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (ct.includes('application/json')) {
    return next();
  }
  if (ct.includes('multipart/form-data')) {
    return subscriptionSubmitUpload(req, res, (err) => {
      if (err) {
        return res.status(400).json({
          success: false,
          error: err.message || 'Invalid multipart upload',
        });
      }
      return next();
    });
  }
  return next();
}

function normalizeDirectoryVideoCrop(value) {
  if (value == null || value === '') return null;
  let crop = value;
  if (typeof crop === 'string') {
    try {
      crop = JSON.parse(crop);
    } catch {
      return null;
    }
  }
  if (!crop || typeof crop !== 'object' || Array.isArray(crop)) return null;
  const aspect = Number(crop.aspect);
  const frameWidth = Number(crop.frameWidth);
  const frameHeight = Number(crop.frameHeight);
  const frameLeft = Number(crop.frameLeft);
  const frameTop = Number(crop.frameTop);
  if (![aspect, frameWidth, frameHeight, frameLeft, frameTop].every(Number.isFinite)) {
    return null;
  }
  // Kept as framed, also when zoomed out: the card shows what the editor showed.
  if (aspect <= 0 || frameWidth <= 0 || frameHeight <= 0) return null;

  return {aspect, frameWidth, frameHeight, frameLeft, frameTop};
}

/** Crop-editor letterbox fill used by CircleImageCropModal (composeFramedImage). */
const PROFILE_CROP_EDITOR_BG = {r: 0x1e, g: 0x1d, b: 0x27};

/**
 * Auto-orient and strip crop-editor letterboxing so a re-opened profile photo
 * still fills the circle / horizontal frame (no tiny floating image).
 * Falls back to the original bytes if sharp is unavailable or trim is unsafe.
 * keepFrame skips the strip: a horizontal cover is stored exactly as framed.
 */
async function prepareProfileImageUpload(file, {keepFrame = false} = {}) {
  const originalBuffer = file?.buffer;
  const originalType = file?.mimetype || 'image/jpeg';
  if (!originalBuffer || !Buffer.isBuffer(originalBuffer) || originalBuffer.length < 32) {
    return {
      buffer: originalBuffer,
      contentType: originalType,
      ext: null,
    };
  }

  let sharp;
  try {
    sharp = require('sharp');
  } catch (err) {
    console.warn('[prepareProfileImageUpload] sharp unavailable:', err?.message);
    return {buffer: originalBuffer, contentType: originalType, ext: null};
  }

  try {
    const oriented = sharp(originalBuffer, {failOn: 'none'}).rotate();
    const origMeta = await oriented.metadata();
    const origW = Math.max(1, origMeta.width || 1);
    const origH = Math.max(1, origMeta.height || 1);

    let outputBuffer = null;
    let outW = origW;
    let outH = origH;
    try {
      const trimmed = await sharp(originalBuffer, {failOn: 'none'})
        .rotate()
        .trim({
          background: PROFILE_CROP_EDITOR_BG,
          threshold: 28,
        })
        .jpeg({quality: 90, mozjpeg: true})
        .toBuffer({resolveWithObject: true});
      const removedRatio = Math.max(
        (origW - trimmed.info.width) / origW,
        (origH - trimmed.info.height) / origH,
      );
      // Accept only a real letterbox strip — ignore tiny noise and near-empty trims.
      if (
        !keepFrame &&
        removedRatio >= 0.03 &&
        removedRatio <= 0.75 &&
        trimmed.info.width >= 32 &&
        trimmed.info.height >= 32
      ) {
        outputBuffer = trimmed.data;
        outW = trimmed.info.width;
        outH = trimmed.info.height;
      }
    } catch (_) {
      // trim can throw when no matching border exists — fall through.
    }

    if (!outputBuffer) {
      outputBuffer = await sharp(originalBuffer, {failOn: 'none'})
        .rotate()
        .jpeg({quality: 90, mozjpeg: true})
        .toBuffer();
    }

    return {
      buffer: outputBuffer,
      contentType: 'image/jpeg',
      ext: 'jpg',
      width: outW,
      height: outH,
    };
  } catch (err) {
    console.warn('[prepareProfileImageUpload] failed, using raw upload:', err?.message);
    return {buffer: originalBuffer, contentType: originalType, ext: null};
  }
}

// Submit subscription form (all types: broker, company, professional)
app.post('/api/subscription/submit', subscriptionSubmitParser, async (req, res) => {
  try {
    const {
      subscriptionType, // 'broker', 'company', 'professional'
      email,
      phone,
      name,
      businessName,
      businessAddress,
      brokerageLicenseNumber, // For broker subscriptions
      brokerOfficeName, // For broker subscriptions
      agentName, // For broker subscriptions
      dealerNumber,
      companyId,
      contactPersonName,
      officePhone,
      mobilePhone,
      virtualPhone,
      hidePrivatePhone, // hide מספר פרטי ישיר on the profile / ads
      companyWebsite,
      description,
      types, // Array of selected types (for professional)
      specializations, // תחומי התמחות — professional + broker
      activityRegions, // Array of selected regions (for broker)
      agreedToTerms,
      marketerPlan, // project_marketer: 'single' | 'team5' | 'team10'
      companyPlan, // company: 'projects5' | 'projects10' | 'multi'
      profile_picture_url, // Optional: URL from stage-1 upload (profile-pics bucket)
      directory_cover_url, // Optional: horizontal crop shown on the professionals directory card
      directory_video_crop, // Optional: horizontal framing for a profile video in the directory card
      company_logo_url, // Optional: pre-uploaded logo URL (saved as-is to company_logo_url column for all 3 subscription types)
      video_url, // Optional: pre-uploaded intro video URL (Android JSON submit)
      deferVerificationEmail, // When true, email is sent only from POST /api/subscription/resend-code
    } = req.body;

    // Validate required fields based on subscription type
    if (
      subscriptionType === 'project_marketer' ||
      subscriptionType === 'company' ||
      subscriptionType === 'business'
    ) {
      if (!businessName || !contactPersonName || !email || !officePhone) {
        return res.status(400).json({ 
          success: false, 
          error: 'Missing required fields (businessName, contactPersonName, email, officePhone)' 
        });
      }
    } else if (subscriptionType === 'broker') {
      // For broker: email, phone, name (agentName), brokerageLicenseNumber, brokerOfficeName are required
      if (!email || !phone || !name || !brokerageLicenseNumber || !brokerOfficeName) {
        return res.status(400).json({ 
          success: false, 
          error: 'Missing required fields for broker subscription. Please provide email, phone, agent name, brokerage license number, and broker office name.' 
        });
      }
    } else {
      // For professional: email, office phone, and name (or businessName) are required
      if (!email || !officePhone || (!name && !businessName)) {
        return res.status(400).json({ 
          success: false, 
          error: 'Missing required fields. Please provide email, office phone, and name/business name.' 
        });
      }
    }

    const emailNorm = normalizeSubscriptionEmail(email);
    if (!isValidSubscriptionEmail(emailNorm)) {
      return res.status(400).json({
        success: false,
        error: 'כתובת מייל לא תקינה',
      });
    }

    try {
      await assertEmailAvailableForRegistration(emailNorm);
    } catch (emailErr) {
      if (emailErr.statusCode === 409) {
        return registrationEmailTakenResponse(res);
      }
      throw emailErr;
    }

    // Upload files to Supabase Storage (or use profile_picture_url if already uploaded at stage 1)
    const fileUrls = {};
    if (profile_picture_url && typeof profile_picture_url === 'string' && profile_picture_url.trim()) {
      fileUrls.profilePicture = profile_picture_url.trim();
    }
    if (company_logo_url && typeof company_logo_url === 'string' && company_logo_url.trim()) {
      fileUrls.companyLogo = company_logo_url.trim();
    }
    if (video_url && typeof video_url === 'string' && video_url.trim()) {
      fileUrls.video = video_url.trim();
    }
    if (req.files) {
      // Upload profile picture only if not already provided (e.g. uploaded when moving stage 1 → 2)
      if (!fileUrls.profilePicture && req.files.profilePicture && req.files.profilePicture[0]) {
        const profileFile = req.files.profilePicture[0];
        const prepared = await prepareProfileImageUpload(profileFile);
        const fileName = `profile-${Date.now()}.${prepared.ext || 'jpg'}`;
        const { data, error } = await supabase.storage
          .from('profile-pics')
          .upload(fileName, prepared.buffer, {
            contentType: prepared.contentType || 'image/jpeg',
            upsert: false
          });
        if (!error && data) {
          const { data: urlData } = supabase.storage
            .from('profile-pics')
            .getPublicUrl(fileName);
          fileUrls.profilePicture = urlData.publicUrl;
        } else if (error) {
          console.error('Profile picture upload to profile-pics failed:', error.message, '- Ensure bucket "profile-pics" exists in Supabase Storage.');
        }
      }

      // Upload additional images
      if (req.files.additionalImages) {
        fileUrls.additionalImages = [];
        for (const file of req.files.additionalImages) {
          const fileName = `additional-${Date.now()}-${file.originalname}`;
          const { data, error } = await supabase.storage
            .from('user-pohto-video')
            .upload(`additional/${fileName}`, file.buffer, {
              contentType: file.mimetype,
              upsert: false
            });
          
          if (!error && data) {
            const { data: urlData } = supabase.storage
              .from('user-pohto-video')
              .getPublicUrl(`additional/${fileName}`);
            fileUrls.additionalImages.push(urlData.publicUrl);
          }
        }
      }

      // Upload company logo (applies to all 3 subscription types: company, broker, professional).
      // Saved URL is stored in the `company_logo_url` column below.
      if (!fileUrls.companyLogo && req.files.companyLogo && req.files.companyLogo[0]) {
        const logoFile = req.files.companyLogo[0];
        const fileName = `logo-${Date.now()}-${logoFile.originalname}`;
        const { data, error } = await supabase.storage
          .from('user-pohto-video')
          .upload(`logos/${fileName}`, logoFile.buffer, {
            contentType: logoFile.mimetype,
            upsert: false
          });
        
        if (!error && data) {
          const { data: urlData } = supabase.storage
            .from('user-pohto-video')
            .getPublicUrl(`logos/${fileName}`);
          fileUrls.companyLogo = urlData.publicUrl;
        }
      }

      // Upload profile intro video (profile-vids; fallback to user-pohto-video if bucket missing)
      if (req.files.video && req.files.video[0]) {
        const videoFile = req.files.video[0];
        const safeVideoName = (videoFile.originalname || 'video.mp4')
          .replace(/[^a-zA-Z0-9._-]/g, '_')
          .replace(/^_+|_+$/g, '') || 'video.mp4';
        const fileName = `video-${Date.now()}-${safeVideoName}`;
        const objectPath = `profile-videos/${fileName}`;
        let bucket = 'profile-vids';
        let { data, error } = await supabase.storage
          .from(bucket)
          .upload(objectPath, videoFile.buffer, {
            contentType: videoFile.mimetype || 'video/mp4',
            upsert: false,
          });

        if (error) {
          console.warn(
            '[subscription] profile-vids upload failed, trying user-pohto-video:',
            error.message,
          );
          bucket = 'user-pohto-video';
          const fallbackPath = `profile-videos/${fileName}`;
          const r2 = await supabase.storage
            .from(bucket)
            .upload(fallbackPath, videoFile.buffer, {
              contentType: videoFile.mimetype || 'video/mp4',
              upsert: false,
            });
          data = r2.data;
          error = r2.error;
          if (!error && data) {
            const { data: urlData } = supabase.storage
              .from(bucket)
              .getPublicUrl(fallbackPath);
            fileUrls.video = urlData.publicUrl;
          } else if (error) {
            console.error(
              'Profile video upload failed (profile-vids and fallback):',
              error.message,
            );
          }
        } else if (data) {
          const { data: urlData } = supabase.storage
            .from(bucket)
            .getPublicUrl(objectPath);
          fileUrls.video = urlData.publicUrl;
        }
      }
    }

    // Generate verification code
    const verificationCode = Math.floor(100000 + Math.random() * 900000).toString();

    // Save subscription data to database
    // Ensure subscription_type is preserved for every B2B flow
    const subscriptionData = {
      subscription_type: subscriptionType, // broker | company | professional | project_marketer
      email: emailNorm,
      phone: phone || officePhone,
      name: name || agentName || businessName || contactPersonName, // Use name, agentName, businessName, or contactPersonName
      business_name: businessName || brokerOfficeName, // For broker: brokerOfficeName, for others: businessName
      business_address: businessAddress,
      brokerage_license_number: brokerageLicenseNumber || null, // For broker subscriptions
      broker_office_name: brokerOfficeName || null, // For broker subscriptions
      dealer_number: dealerNumber,
      company_id: companyId,
      contact_person_name: contactPersonName,
      office_phone: officePhone,
      mobile_phone: mobilePhone,
      virtual_phone:
        virtualPhone && String(virtualPhone).trim() ? String(virtualPhone).trim() : null,
      hide_private_phone:
        hidePrivatePhone === true || hidePrivatePhone === 'true' || hidePrivatePhone === '1',
      company_website: companyWebsite,
      description,
      types: types ? (Array.isArray(types) ? JSON.stringify(types) : types) : null, // For professional
      specializations: specializations ? (Array.isArray(specializations) ? JSON.stringify(specializations) : specializations) : null, // תחומי התמחות — professional + broker
      activity_regions: activityRegions ? (Array.isArray(activityRegions) ? JSON.stringify(activityRegions) : activityRegions) : null, // For broker
      profile_picture_url: fileUrls.profilePicture || null,
      directory_cover_url:
        directory_cover_url && String(directory_cover_url).trim()
          ? String(directory_cover_url).trim()
          : null,
      directory_video_crop: normalizeDirectoryVideoCrop(directory_video_crop),
      additional_images_urls: fileUrls.additionalImages ? JSON.stringify(fileUrls.additionalImages) : null,
      company_logo_url: fileUrls.companyLogo || null,
      video_url: fileUrls.video || null,
      verification_code: verificationCode,
      verification_code_expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(), // 15 minutes from now (UTC)
      agreed_to_terms: agreedToTerms || false,
      status: 'pending_verification',
      max_published_listings: DEFAULT_MONTHLY_LISTING_QUOTA,
      created_at: new Date().toISOString()
    };

    if (subscriptionType === 'project_marketer') {
      const plan = String(marketerPlan || 'single').trim();
      const normalizedPlan = Object.prototype.hasOwnProperty.call(
        MARKETER_SEAT_LIMIT_BY_PLAN,
        plan,
      )
        ? plan
        : 'single';
      subscriptionData.marketer_plan = normalizedPlan;
      subscriptionData.marketer_seat_limit =
        MARKETER_SEAT_LIMIT_BY_PLAN[normalizedPlan];
    }

    if (subscriptionType === 'company' || subscriptionType === 'business') {
      const plan = String(companyPlan || '').trim();
      if (
        Object.prototype.hasOwnProperty.call(COMPANY_LISTING_LIMIT_BY_PLAN, plan)
      ) {
        subscriptionData.company_plan = plan;
      }
    }

    let insertRow = subscriptionData;
    let { data: subscription, error: dbError } = await supabase
      .from('subscriptions')
      .insert([insertRow])
      .select()
      .single();
    if (dbError && isMissingHidePrivatePhoneColumnError(dbError)) {
      insertRow = omitHidePrivatePhone(insertRow);
      ({ data: subscription, error: dbError } = await supabase
        .from('subscriptions')
        .insert([insertRow])
        .select()
        .single());
    }

    if (dbError) {
      console.error('Database error:', dbError);
      if (isUniqueEmailViolation(dbError)) {
        return registrationEmailTakenResponse(res);
      }
      return res.status(500).json({ 
        success: false, 
        error: 'Failed to save subscription data',
        details: dbError.message 
      });
    }

    await syncVirtualNumberForwarding(subscription);

    const submitPassword = req.body?.password != null ? String(req.body.password) : '';
    if (isB2BSubscriptionType(subscriptionType) && submitPassword.length >= MIN_PASSWORD_LENGTH) {
      try {
        await persistSubscriptionPasswordHash(subscription.id, submitPassword);
      } catch (pwdErr) {
        console.error('[subscription/submit] password save failed:', pwdErr.message);
        return res.status(pwdErr.statusCode || 500).json({
          success: false,
          error: pwdErr.message || 'Failed to save password',
        });
      }
    }

    const shouldDeferEmail =
      deferVerificationEmail === true ||
      deferVerificationEmail === 'true' ||
      deferVerificationEmail === 1 ||
      deferVerificationEmail === '1';

    if (!shouldDeferEmail) {
      await sendVerificationEmail(emailNorm, verificationCode, subscriptionType);
    }

    if (subscription.video_url && muxVideo.isVideoUrl(subscription.video_url)) {
      muxVideo.scheduleVideoProcessing(
        supabase,
        'subscription',
        subscription.id,
        subscription.video_url,
      );
    }

    res.json({
      success: true,
      subscriptionId: subscription.id,
      verificationEmailDeferred: shouldDeferEmail,
      message: shouldDeferEmail
        ? 'Subscription saved. Set a password and tap send verification code to receive the email.'
        : 'Subscription submitted. Verification code sent by email.',
    });

  } catch (error) {
    console.error('Error submitting subscription:', error);
    res.status(500).json({ 
      success: false, 
      error: error.message 
    });
  }
});

// Verify email with code
app.post('/api/subscription/verify', async (req, res) => {
  try {
    const { email, verificationCode, subscriptionId, password: passwordRaw } =
      req.body;

    if (!verificationCode) {
      return res.status(400).json({ 
        success: false, 
        error: 'Verification code is required' 
      });
    }

    if (!email && !subscriptionId) {
      return res.status(400).json({ 
        success: false, 
        error: 'Email or subscription ID is required' 
      });
    }

    // The code was already accepted and the second email is on its way.
    let skipEmailCheck = false;
    if (subscriptionId) {
      const { data: awaiting } = await supabase
        .from('subscriptions')
        .select(
          'id, email, status, verified_at, verification_code_expires_at, password_hash, ' +
            'subscription_type, company_plan, marketer_plan, parent_subscription_id, free_months',
        )
        .eq('id', subscriptionId)
        .maybeSingle();
      skipEmailCheck = skipsSignupEmailCheck(awaiting?.email);
      if (isAwaitingCompletion(awaiting) && !skipEmailCheck) {
        const sent = await requestSignupCompletion(awaiting);
        const proven = Boolean(
          passwordRaw &&
            awaiting.password_hash &&
            verifyPassword(String(passwordRaw), awaiting.password_hash),
        );
        return completionRequiredResponse(res, awaiting, sent, proven);
      }
    }

    // Find subscription by ID (preferred) or email and verification code
    let query = supabase
      .from('subscriptions')
      .select('*');
    
    if (subscriptionId) {
      query = query.eq('id', subscriptionId);
    } else {
      query = query.eq('email', email);
    }
    
    query = query.eq('status', 'pending_verification');
    if (!skipEmailCheck) query = query.eq('verification_code', verificationCode);
    
    const { data: subscription, error } = await query.maybeSingle();

    if (error || !subscription) {
      return res.status(400).json({ 
        success: false, 
        error: 'Invalid verification code' 
      });
    }

    if (
      isB2BSubscriptionType(subscription.subscription_type) &&
      !subscription.password_hash
    ) {
      const pwd = String(passwordRaw || '');
      if (pwd.length < MIN_PASSWORD_LENGTH) {
        return res.status(400).json({
          success: false,
          error: 'יש להגדיר סיסמה לפני אימות המייל',
        });
      }
      try {
        await persistSubscriptionPasswordHash(subscription.id, pwd);
        subscription.password_hash = 'set';
      } catch (pwdErr) {
        return res.status(pwdErr.statusCode || 500).json({
          success: false,
          error: pwdErr.message || 'Failed to save password',
        });
      }
    }

    // Check if code is expired
    if (skipEmailCheck) {
      console.log('[subscription/verify] email check skipped for', subscription.id);
    } else if (!subscription.verification_code_expires_at) {
      console.warn('No expiration date found for subscription:', subscription.id);
      // If no expiration date, allow verification (for backward compatibility)
    } else {
      // Parse expiration date - handle timezone issues
      // Supabase TIMESTAMP columns store dates in UTC, but may return them without 'Z'
      let expiresAt;
      const rawExpiresAt = subscription.verification_code_expires_at;
      
      if (typeof rawExpiresAt === 'string') {
        // If it already has timezone info, parse directly
        if (rawExpiresAt.endsWith('Z') || rawExpiresAt.includes('+') || rawExpiresAt.match(/-\d{2}:\d{2}$/)) {
          expiresAt = new Date(rawExpiresAt);
        } else {
          // Date without timezone - Supabase stores TIMESTAMP as UTC, so append 'Z' to treat as UTC
          // Handle both formats: '2026-01-29T13:36:46.32' and '2026-01-29T13:36:46'
          const dateStr = rawExpiresAt.includes('.') ? rawExpiresAt : rawExpiresAt + '.000';
          expiresAt = new Date(dateStr + 'Z');
        }
      } else {
        expiresAt = new Date(rawExpiresAt);
      }
      
      // Validate the parsed date
      if (isNaN(expiresAt.getTime())) {
        console.error('Invalid expiration date:', rawExpiresAt);
        // If we can't parse it, allow verification (better UX than blocking)
        expiresAt = new Date(Date.now() + 15 * 60 * 1000); // Set to 15 min from now
      }
      
      const now = new Date();
      
      // Add logging for debugging
      const timeUntilExpiry = expiresAt - now;
      const minutesUntilExpiry = Math.round(timeUntilExpiry / 1000 / 60);
      
      console.log('Verification code expiration check:', {
        subscriptionId: subscription.id,
        email: subscription.email,
        expiresAt: expiresAt.toISOString(),
        now: now.toISOString(),
        expiresInMinutes: minutesUntilExpiry,
        isExpired: expiresAt < now,
        rawExpiresAt: rawExpiresAt,
        rawType: typeof rawExpiresAt
      });
      
      // Check if expired
      // Note: We check if expiresAt is less than now (code has expired)
      if (expiresAt < now) {
        console.warn('Code expired:', {
          expiresAt: expiresAt.toISOString(),
          now: now.toISOString(),
          differenceMinutes: minutesUntilExpiry
        });
        return res.status(400).json({ 
          success: false, 
          error: `Verification code has expired. Please request a new code. (Expired ${Math.abs(minutesUntilExpiry)} minutes ago)` 
        });
      }
    }

    if (
      wantsCompletionStep(req) &&
      !skipEmailCheck &&
      isB2BSubscriptionType(subscription.subscription_type)
    ) {
      const sent = await requestSignupCompletion(subscription);
      return completionRequiredResponse(res, subscription, sent, true);
    }

    let updatedSubscription;
    let subscriberNumber;
    try {
      ({ updatedSubscription, subscriberNumber } =
        await finalizeSubscriptionVerification(subscription));
    } catch (finalizeErr) {
      const code = finalizeErr.statusCode || 500;
      return res.status(code).json({
        success: false,
        error: finalizeErr.message || 'Failed to verify subscription',
      });
    }

    res.json({
      success: true,
      subscription: signedInSubscriptionForClient(updatedSubscription),
      subscriberNumber: subscriberNumber,
      message: 'Email verified successfully',
    });
  } catch (error) {
    console.error('Error verifying subscription:', error);
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

// The link in the second email: opens the account.
app.get('/api/subscription/complete', async (req, res) => {
  const page = (status, title, text) =>
    res
      .status(status)
      .set('Cache-Control', 'no-store')
      .type('html')
      .send(completionPageHtml(title, text));
  try {
    const token = readCompletionToken('completion', req.query?.token);
    if (!token) {
      return page(400, 'הקישור לא תקין', 'אפשר לפתוח את הקישור שוב מתוך המייל שקיבלת.');
    }
    const { data: subscription, error } = await supabase
      .from('subscriptions')
      .select('*')
      .eq('id', token.subscriptionId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!subscription) {
      return page(404, 'החשבון לא נמצא', 'אפשר להירשם מחדש באתר או באפליקציה.');
    }
    if (subscription.status === 'verified' || subscription.status === 'active') {
      return page(200, 'ההרשמה כבר הושלמה', 'אפשר לחזור לאפליקציה או לאתר. החשבון כבר פתוח.');
    }
    if (!isAwaitingCompletion(subscription)) {
      return page(400, 'הקישור לא תקין', 'אפשר לפנות אלינו במייל info@pi2701.com.');
    }
    if (token.expired) {
      return page(410, 'תוקף הקישור הסתיים', 'במסך ההמתנה אפשר לבקש שנשלח שוב את המייל.');
    }
    await finalizeSubscriptionVerification(subscription);
    return page(200, 'החשבון נפתח', 'אפשר לחזור לאפליקציה או לאתר ולהמשיך.');
  } catch (error) {
    console.error('Error completing subscription:', error?.message || error);
    return page(500, 'משהו השתבש', 'אפשר לנסות לפתוח את הקישור שוב בעוד דקה.');
  }
});

// The waiting screen asks here whether the emailed link was opened.
app.post('/api/subscription/completion-status', async (req, res) => {
  try {
    const token = readCompletionToken('hold', req.body?.holdToken);
    if (!token || token.expired) {
      return res.status(400).json({
        success: false,
        code: 'HOLD_ENDED',
        error: 'יש להתחבר עם המייל והסיסמה.',
      });
    }
    const { data: subscription, error } = await supabase
      .from('subscriptions')
      .select('*')
      .eq('id', token.subscriptionId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (subscription?.status === 'verified' || subscription?.status === 'active') {
      return res.json({
        success: true,
        completed: true,
        subscription: signedInSubscriptionForClient(subscription),
      });
    }
    if (isAwaitingCompletion(subscription)) {
      return res.json({ success: true, completed: false });
    }
    return res.status(404).json({
      success: false,
      code: 'HOLD_ENDED',
      error: 'החשבון לא נמצא. אפשר להירשם מחדש.',
    });
  } catch (error) {
    console.error('Error in completion-status:', error?.message || error);
    return res.status(500).json({ success: false, error: 'משהו השתבש. נסו שוב.' });
  }
});

// Apply promo code during registration (extends the base 3-month access period by 3/6/12 months).
app.post('/api/subscription/apply-promo-code', async (req, res) => {
  try {
    const { subscriptionId, code } = req.body || {};
    if (!subscriptionId) {
      return res.status(400).json({
        success: false,
        error: 'subscriptionId is required',
      });
    }

    const result = await applyPromoCodeToSubscription(subscriptionId, code);
    res.json({
      success: true,
      subscription: sanitizeSubscriptionForClient(result.subscription),
      promoCode: result.promoCode,
      bonusMonths: result.bonusMonths,
      totalMonths: result.totalMonths,
      freeMonths: result.freeMonths,
      baseMonths: BASE_ACCESS_MONTHS,
      accessExpiresAt: result.accessExpiresAt,
      maxPublishedListings: result.maxPublishedListings,
      defaultQuota: DEFAULT_MONTHLY_LISTING_QUOTA,
      message: result.freeMonths
        ? `${result.freeMonths} חודשים חינם, בלי כרטיס אשראי. אחר כך החשבון יינעל עד לתשלום.`
        : 'קוד הקופון הופעל בהצלחה',
    });
  } catch (err) {
    const status = err.statusCode || 500;
    if (status >= 500) {
      console.error('POST /api/subscription/apply-promo-code:', err);
    }
    res.status(status).json({
      success: false,
      error: err.message || 'Failed to apply promo code',
    });
  }
});

// Stage 2: set password before email verification (B2B only)
app.post('/api/subscription/set-password', async (req, res) => {
  try {
    const { subscriptionId, password } = req.body || {};
    if (!subscriptionId) {
      return res.status(400).json({
        success: false,
        error: 'subscriptionId is required',
      });
    }
    const pwd = String(password || '');
    if (pwd.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({
        success: false,
        error: `הסיסמה חייבת להכיל לפחות ${MIN_PASSWORD_LENGTH} תווים`,
      });
    }

    const { data: subscription, error } = await supabase
      .from('subscriptions')
      .select('id, email, status, subscription_type, password_hash, verified_at')
      .eq('id', subscriptionId)
      .single();

    if (error || !subscription) {
      return res.status(404).json({
        success: false,
        error: 'Subscription not found',
      });
    }
    const canSetPassword =
      (subscription.status === 'pending_verification' &&
        !isAwaitingCompletion(subscription)) ||
      ((subscription.status === 'verified' ||
        subscription.status === 'active') &&
        !subscription.password_hash);
    if (!canSetPassword) {
      return res.status(400).json({
        success: false,
        error: 'Cannot set password for this subscription state',
      });
    }
    if (!isB2BSubscriptionType(subscription.subscription_type)) {
      return res.status(400).json({
        success: false,
        error: 'Password registration applies to business subscriptions only',
      });
    }

    try {
      await persistSubscriptionPasswordHash(subscriptionId, pwd);
    } catch (pwdErr) {
      return res.status(pwdErr.statusCode || 500).json({
        success: false,
        error: pwdErr.message || 'Failed to save password',
      });
    }

    const { data: updated, error: updateError } = await supabase
      .from('subscriptions')
      .select('id, email, status, subscription_type')
      .eq('id', subscriptionId)
      .single();

    if (updateError) {
      return res.status(500).json({
        success: false,
        error: updateError.message || 'Failed to load subscription',
      });
    }

    res.json({
      success: true,
      subscription: sanitizeSubscriptionForClient(updated),
      message: 'Password saved',
    });
  } catch (err) {
    console.error('Error in set-password:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// B2B sign-in: email + password
app.post('/api/auth/login', async (req, res) => {
  try {
    const emailRaw = req.body?.email != null ? String(req.body.email).trim() : '';
    const emailNorm = emailRaw.toLowerCase();
    const password = String(req.body?.password || '');

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailNorm)) {
      return res.status(400).json({
        success: false,
        error: 'כתובת מייל לא תקינה',
      });
    }
    if (!password) {
      return res.status(400).json({
        success: false,
        error: 'נא להזין סיסמה',
      });
    }

    const { data: subscription, error } = await supabase
      .from('subscriptions')
      .select('*')
      .ilike('email', emailNorm)
      .in('status', ['verified', 'active'])
      .limit(1)
      .maybeSingle();

    if (error) {
      return res.status(500).json({
        success: false,
        error: error.message || 'Login failed',
      });
    }

    if (!subscription) {
      const { data: awaiting } = await supabase
        .from('subscriptions')
        .select('*')
        .ilike('email', emailNorm)
        .eq('status', 'pending_verification')
        .limit(1)
        .maybeSingle();
      if (
        isAwaitingCompletion(awaiting) &&
        awaiting.password_hash &&
        verifyPassword(password, awaiting.password_hash)
      ) {
        const sent = await requestSignupCompletion(awaiting);
        return completionRequiredResponse(res, awaiting, sent, true);
      }
      return res.status(401).json({
        success: false,
        error: 'מייל או סיסמה שגויים',
      });
    }

    if (
      isB2BSubscriptionType(subscription.subscription_type) &&
      !subscription.password_hash
    ) {
      return res.status(401).json({
        success: false,
        code: 'NO_PASSWORD_SET',
        error:
          'לא הוגדרה סיסמה לחשבון. השלימו הרשמה (שלחו קוד אימות עם סיסמה) או הגדירו סיסמה מחדש.',
      });
    }

    if (
      !subscription.password_hash ||
      !verifyPassword(password, subscription.password_hash)
    ) {
      return res.status(401).json({
        success: false,
        error: 'מייל או סיסמה שגויים',
      });
    }

    res.json({
      success: true,
      subscription: signedInSubscriptionForClient(subscription),
    });
  } catch (err) {
    console.error('Error in auth/login:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Dev/test only: verify without email code (set ALLOW_SKIP_EMAIL_VERIFICATION=1 in .env)
app.post('/api/subscription/verify-skip-test', async (req, res) => {
  try {
    if (!allowSkipEmailVerificationTest()) {
      return res.status(403).json({
        success: false,
        code: 'SKIP_VERIFY_DISABLED',
        error:
          'דילוג אימות (בדיקה) כבוי בשרת זה.',
      });
    }
    const { subscriptionId, email, password: passwordRaw } = req.body || {};
    if (!subscriptionId) {
      return res.status(400).json({
        success: false,
        error: 'subscriptionId is required',
      });
    }

    const { data: subscription, error } = await supabase
      .from('subscriptions')
      .select('*')
      .eq('id', subscriptionId)
      .eq('status', 'pending_verification')
      .single();

    if (error || !subscription) {
      return res.status(400).json({
        success: false,
        error: 'Subscription not found or already verified',
      });
    }

    if (
      isB2BSubscriptionType(subscription.subscription_type) &&
      !subscription.password_hash
    ) {
      const pwd = String(passwordRaw || '');
      if (pwd.length < MIN_PASSWORD_LENGTH) {
        return res.status(400).json({
          success: false,
          error: 'יש להגדיר סיסמה לפני אימות',
        });
      }
      try {
        await persistSubscriptionPasswordHash(subscription.id, pwd);
        subscription.password_hash = 'set';
      } catch (pwdErr) {
        return res.status(pwdErr.statusCode || 500).json({
          success: false,
          error: pwdErr.message || 'Failed to save password',
        });
      }
    }

    if (email && String(email).trim() && subscription.email !== String(email).trim()) {
      return res.status(400).json({
        success: false,
        error: 'Email does not match this subscription',
      });
    }

    let updatedSubscription;
    let subscriberNumber;
    try {
      ({ updatedSubscription, subscriberNumber } =
        await finalizeSubscriptionVerification(subscription));
    } catch (finalizeErr) {
      const code = finalizeErr.statusCode || 500;
      return res.status(code).json({
        success: false,
        error: finalizeErr.message || 'Failed to verify subscription',
      });
    }

    console.warn('[TEST] Email verification skipped for subscription', subscriptionId);

    res.json({
      success: true,
      subscription: signedInSubscriptionForClient(updatedSubscription),
      subscriberNumber,
      message: 'Verification skipped (test mode)',
    });
  } catch (error) {
    console.error('Error in verify-skip-test:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// Resend verification code
app.post('/api/subscription/resend-code', async (req, res) => {
  try {
    const { email, subscriptionId, password: passwordRaw } = req.body;

    if (!email && !subscriptionId) {
      return res.status(400).json({ 
        success: false, 
        error: 'Email or subscription ID is required' 
      });
    }

    // Find subscription by ID (preferred) or email
    let query = supabase
      .from('subscriptions')
      .select('*');
    
    if (subscriptionId) {
      query = query.eq('id', subscriptionId);
    } else {
      query = query.eq('email', email);
    }
    
    query = query.eq('status', 'pending_verification');
    
    const { data: subscription, error } = await query.single();

    if (error || !subscription) {
      console.error('Subscription lookup error:', error);
      console.error('Looking for:', { email, subscriptionId });
      return res.status(404).json({ 
        success: false, 
        error: 'Subscription not found. Please make sure you completed the form submission.' 
      });
    }

    if (isAwaitingCompletion(subscription)) {
      const sent = await requestSignupCompletion(subscription);
      if (!sent) return completionRequiredResponse(res, subscription, false);
      return res.json({ success: true, message: COMPLETION_MESSAGE_HE });
    }

    let subscriptionRow = subscription;
    if (
      isB2BSubscriptionType(subscription.subscription_type) &&
      passwordRaw
    ) {
      try {
        await persistSubscriptionPasswordHash(subscription.id, passwordRaw);
        subscriptionRow = { ...subscription, password_hash: 'set' };
      } catch (pwdErr) {
        return res.status(pwdErr.statusCode || 500).json({
          success: false,
          error: pwdErr.message || 'Failed to save password before sending code',
        });
      }
    } else if (
      isB2BSubscriptionType(subscription.subscription_type) &&
      !subscription.password_hash
    ) {
      return res.status(400).json({
        success: false,
        error: 'יש להגדיר סיסמה לפני שליחת מייל האימות',
      });
    }

    // Generate new verification code
    const verificationCode = Math.floor(100000 + Math.random() * 900000).toString();

    // Update subscription with new code
    const { error: updateError } = await supabase
      .from('subscriptions')
      .update({
        verification_code: verificationCode,
        verification_code_expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString()
      })
      .eq('id', subscriptionRow.id);

    if (updateError) {
      return res.status(500).json({ 
        success: false, 
        error: 'Failed to resend verification code' 
      });
    }

    const sendTo =
      subscriptionRow.email ||
      (email && String(email).trim() ? String(email).trim() : '');
    if (!sendTo) {
      return res.status(400).json({
        success: false,
        error: 'No email on file for this subscription',
      });
    }

    await sendVerificationEmail(
      sendTo,
      verificationCode,
      subscriptionRow.subscription_type,
    );

    res.json({
      success: true,
      message: 'Verification code sent successfully',
    });

  } catch (error) {
    console.error('Error resending code:', error);
    res.status(500).json({ 
      success: false, 
      error: error.message 
    });
  }
});

/** Forgot password: reset B2B password and email the new one (hash-only storage). */
async function handleForgotPasswordByEmail(req, res) {
  try {
    const emailRaw = req.body && req.body.email != null ? String(req.body.email).trim() : '';
    const emailNorm = emailRaw.toLowerCase();
    const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailNorm);
    if (!emailOk) {
      return res.status(400).json({
        success: false,
        error: 'אנא הזן כתובת מייל תקינה',
      });
    }

    const { data: rows, error } = await supabase
      .from('subscriptions')
      .select('id, email, subscription_type, password_hash, status')
      .in('status', ['verified', 'active'])
      .ilike('email', emailNorm)
      .limit(1);

    if (error) {
      console.error('forgot-password lookup:', error);
    }

    const subscription = rows && rows[0];
    if (
      subscription &&
      isB2BSubscriptionType(subscription.subscription_type) &&
      subscription.password_hash
    ) {
      const toEmail = subscription.email || emailRaw;
      const newPassword = generateTemporaryPassword(12);
      try {
        await persistSubscriptionPasswordHash(subscription.id, newPassword);
        await sendPasswordRecoveryEmail(
          toEmail,
          newPassword,
          subscription.subscription_type,
        );
      } catch (pwdErr) {
        console.error('forgot-password reset failed:', pwdErr.message);
      }
    } else {
      console.log('forgot-password: no B2B account with password for email (masked)');
    }

    res.json({
      success: true,
      message: 'אם קיים חשבון למייל זה, נשלח אליו מייל עם הסיסמה.',
    });
  } catch (error) {
    console.error('forgot-password:', error);
    res.status(500).json({ success: false, error: error.message });
  }
}

app.post('/api/auth/forgot-password', handleForgotPasswordByEmail);
// Legacy route — same forgot-password behavior
app.post('/api/subscription/recover-subscriber-code', handleForgotPasswordByEmail);

app.get('/api/subscription/email-available', async (req, res) => {
  try {
    const emailNorm = normalizeSubscriptionEmail(req.query?.email);
    if (!isValidSubscriptionEmail(emailNorm)) {
      return res.status(400).json({
        success: false,
        available: false,
        error: 'כתובת מייל לא תקינה',
      });
    }
    const existing = await findSubscriptionByEmail(emailNorm);
    return res.json({success: true, available: !existing});
  } catch (err) {
    console.error('[subscription/email-available]', err);
    return res.status(500).json({
      success: false,
      available: false,
      error: err?.message || 'Unexpected error',
    });
  }
});

// ---------------------------------------------------------------------------
// Email code for private (regular) users who sign up with email + password.
// Apple / Google sign-ups don't need it. Stateless: the code is never stored;
// the client gets a signed token (email + expiry + HMAC of the code) and sends
// it back with the code to POST /api/users/register-regular.
// ---------------------------------------------------------------------------
const REGULAR_EMAIL_CODE_TTL_MS = 15 * 60 * 1000;

function regularEmailCodeKey() {
  return crypto
    .createHash('sha256')
    .update(`regular-email-code:${process.env.REGULAR_EMAIL_CODE_SECRET || supabaseKey || ''}`)
    .digest();
}

function regularEmailCodeSignature(email, code, exp) {
  return crypto
    .createHmac('sha256', regularEmailCodeKey())
    .update(`${email}|${code}|${exp}`)
    .digest('hex');
}

function makeRegularEmailCodeToken(email, code) {
  const exp = Date.now() + REGULAR_EMAIL_CODE_TTL_MS;
  const sig = regularEmailCodeSignature(email, code, exp);
  return Buffer.from(JSON.stringify({e: email, x: exp, s: sig})).toString('base64url');
}

/** Returns null when the code is valid for this email, otherwise a Hebrew error message. */
function checkRegularEmailCode(email, code, token) {
  const codeStr = String(code || '').replace(/\D/g, '');
  if (!codeStr || !token) return 'אנא הזן את קוד האימות שנשלח למייל';
  let payload;
  try {
    payload = JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8'));
  } catch (_) {
    return 'קוד האימות אינו תקין. בקש קוד חדש.';
  }
  if (!payload || payload.e !== email || !Number.isFinite(payload.x)) {
    return 'קוד האימות אינו תקין. בקש קוד חדש.';
  }
  if (Date.now() > payload.x) return 'פג תוקף הקוד. בקש קוד חדש.';
  const expected = regularEmailCodeSignature(email, codeStr, payload.x);
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(String(payload.s || ''), 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return 'קוד האימות שגוי';
  }
  return null;
}

const sendRegularSignupCodeEmail = async (email, code) => {
  if (resend) {
    try {
      const result = await resend.emails.send({
        from: process.env.EMAIL_FROM || 'onboarding@resend.dev',
        to: email,
        subject: 'קוד אימות - הרשמה ל-PI',
        html: `
          <div dir="rtl" style="font-family: Arial, sans-serif; text-align: right;">
            <h2>שלום,</h2>
            <p>תודה על הרשמתך ל-PI.</p>
            <p>קוד האימות שלך הוא:</p>
            <div style="background-color: #f0f0f0; padding: 20px; text-align: center; font-size: 32px; font-weight: bold; margin: 20px 0; border-radius: 8px;">
              ${code}
            </div>
            <p>קוד זה תקף ל-15 דקות.</p>
            <p>אם לא ביקשת קוד זה, אנא התעלם מהמייל.</p>
            <p>בברכה,<br>צוות PI</p>
          </div>
        `,
      });
      // Resend v6 reports API failures in result.error instead of throwing.
      if (result?.error) {
        console.error('[users/register-regular/send-code] Resend rejected:', result.error);
        return false;
      }
      console.log('[users/register-regular/send-code] email sent via Resend', result?.data?.id || '');
      return true;
    } catch (error) {
      console.error('[users/register-regular/send-code] Resend error:', error);
    }
  }
  console.log(`[users/register-regular/send-code] (no email provider) code for ${email}: ${code}`);
  return false;
};

// POST /api/users/register-regular/send-code { email } → { success, token }
app.post('/api/users/register-regular/send-code', async (req, res) => {
  try {
    const emailNorm = String((req.body || {}).email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailNorm)) {
      return res.status(400).json({success: false, error: 'כתובת מייל לא תקינה'});
    }
    const {data: existing, error: existingErr} = await supabase
      .from('subscriptions')
      .select('id')
      .ilike('email', emailNorm)
      .limit(1)
      .maybeSingle();
    if (existingErr) {
      return res.status(500).json({success: false, error: existingErr.message});
    }
    if (existing) return registrationEmailTakenResponse(res);

    const code = crypto.randomInt(100000, 1000000).toString();
    const sent = await sendRegularSignupCodeEmail(emailNorm, code);
    if (!sent && !skipsSignupEmailCheck(emailNorm)) {
      return res.status(502).json({
        success: false,
        error: 'לא הצלחנו לשלוח את קוד האימות למייל. נסה שוב בעוד רגע.',
      });
    }
    return res.json({success: true, token: makeRegularEmailCodeToken(emailNorm, code)});
  } catch (err) {
    console.error('[users/register-regular/send-code] unexpected:', err);
    return res.status(500).json({success: false, error: err?.message || 'Unexpected error'});
  }
});

// POST /api/users/register-regular – upsert a regular (subscription_type='user') verified subscription by email
// Returns the existing or newly created subscription so the client always gets a real UUID `id`.
app.post('/api/users/register-regular', async (req, res) => {
  try {
    const body = req.body || {};
    const emailRaw = body.email != null ? String(body.email).trim() : '';
    const emailNorm = emailRaw.toLowerCase();
    const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailNorm);
    console.log('[users/register-regular] incoming', {
      hasEmail: !!emailNorm,
      emailPreview: emailNorm ? `${emailNorm.slice(0, 3)}***` : null,
      hasName: !!(body.name && String(body.name).trim()),
      hasPhone: !!(body.phone && String(body.phone).trim()),
      hasProfilePicture: !!(body.profile_picture_url && String(body.profile_picture_url).trim()),
    });
    if (!emailOk) {
      console.warn('[users/register-regular] rejected: invalid email');
      return res.status(400).json({success: false, error: 'Invalid email'});
    }

    const name = body.name != null && String(body.name).trim() ? String(body.name).trim() : null;
    const phone = body.phone != null && String(body.phone).trim() ? String(body.phone).trim() : null;
    const businessAddress =
      body.business_address != null && String(body.business_address).trim()
        ? String(body.business_address).trim()
        : body.address != null && String(body.address).trim()
          ? String(body.address).trim()
          : null;
    const profilePictureUrl =
      body.profile_picture_url != null && String(body.profile_picture_url).trim()
        ? String(body.profile_picture_url).trim()
        : null;
    const password = body.password != null ? String(body.password) : '';

    // Check if a subscription already exists for this email.
    const { data: existing, error: existingErr } = await supabase
      .from('subscriptions')
      .select('*')
      .ilike('email', emailNorm)
      .limit(1)
      .maybeSingle();

    if (existingErr) {
      console.error('[users/register-regular] existing lookup error:', existingErr);
      return res.status(500).json({success: false, error: existingErr.message});
    }

    if (existing) {
      // Explicit registration (password provided) — email must be unique.
      if (password.length >= MIN_PASSWORD_LENGTH) {
        return registrationEmailTakenResponse(res);
      }

      // A business sign-up that waits for its completion link can't get in this way.
      if (isAwaitingCompletion(existing)) {
        return registrationEmailTakenResponse(res);
      }

      // Promote/refresh fields if needed but keep a stable UUID id.
      const updates = {};
      if (existing.status !== 'verified') updates.status = 'verified';
      if (!existing.subscription_type) updates.subscription_type = 'user';
      if (name && !existing.name) updates.name = name;
      if (phone && !existing.phone) updates.phone = phone;
      if (businessAddress && !existing.business_address) {
        updates.business_address = businessAddress;
      }
      if (profilePictureUrl && !existing.profile_picture_url) {
        updates.profile_picture_url = profilePictureUrl;
      }
      if (password.length >= MIN_PASSWORD_LENGTH) {
        updates.password_hash = hashPassword(password);
      } else if (!existing.password_hash) {
        return res.status(400).json({
          success: false,
          error: `הסיסמה חייבת להכיל לפחות ${MIN_PASSWORD_LENGTH} תווים`,
        });
      }
      let row = existing;
      if (Object.keys(updates).length > 0) {
        const { data: updated, error: updErr } = await supabase
          .from('subscriptions')
          .update(updates)
          .eq('id', existing.id)
          .select('*')
          .maybeSingle();
        if (updErr) {
          console.warn('[users/register-regular] update warn:', updErr.message);
        } else if (updated) {
          row = updated;
        }
        console.log('[users/register-regular] existing user updated', {
          id: existing.id,
          updatedKeys: Object.keys(updates),
        });
      } else {
      console.log('[users/register-regular] existing user returned (no changes)', {
        id: existing.id,
      });
      }
      row = await ensureRegularUserReady(row);
      return res.json({
        success: true,
        subscription: sanitizeSubscriptionForClient(row),
        created: false,
      });
    }

    if (password.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({
        success: false,
        error: `הסיסמה חייבת להכיל לפחות ${MIN_PASSWORD_LENGTH} תווים`,
      });
    }

    // New email + password sign-up: check the emailed code. Apps older than the
    // code screen send none; they are let through unless REQUIRE_REGULAR_EMAIL_CODE=true.
    const emailCode = body.email_code ?? body.emailCode;
    const emailCodeToken = body.email_code_token ?? body.emailCodeToken;
    const requireEmailCode = process.env.REQUIRE_REGULAR_EMAIL_CODE === 'true';
    if (
      !skipsSignupEmailCheck(emailNorm) &&
      (emailCode != null || emailCodeToken != null || requireEmailCode)
    ) {
      const codeError = checkRegularEmailCode(emailNorm, emailCode, emailCodeToken);
      if (codeError) {
        return res.status(400).json({success: false, error: codeError, code: 'EMAIL_CODE_INVALID'});
      }
    }

    const insertRow = {
      subscription_type: 'user',
      email: emailNorm,
      name,
      phone,
      business_address: businessAddress,
      profile_picture_url: profilePictureUrl,
      password_hash: hashPassword(password),
      status: 'verified',
      verified_at: new Date().toISOString(),
      subscriber_number: await generateUniqueSubscriberNumber(),
      access_expires_at: addMonths(new Date(), BASE_ACCESS_MONTHS).toISOString(),
      max_published_listings: DEFAULT_MONTHLY_LISTING_QUOTA,
    };
    const bnbHostLock = parseBnbHostLock(body.bnb_host_lock ?? body.bnbHostLock);
    if (bnbHostLock) insertRow.bnb_host_lock = bnbHostLock;

    let { data: inserted, error: insertErr } = await supabase
      .from('subscriptions')
      .insert(insertRow)
      .select('*')
      .single();

    if (insertErr && isMissingBnbHostLockColumnError(insertErr) && insertRow.bnb_host_lock) {
      delete insertRow.bnb_host_lock;
      ({ data: inserted, error: insertErr } = await supabase
        .from('subscriptions')
        .insert(insertRow)
        .select('*')
        .single());
    }

    if (insertErr) {
      console.error('[users/register-regular] insert error:', insertErr);
      if (isUniqueEmailViolation(insertErr)) {
        return registrationEmailTakenResponse(res);
      }
      return res.status(500).json({ success: false, error: insertErr.message });
    }

    const ready = await ensureRegularUserReady(inserted);
    console.log('[users/register-regular] created new subscription', {
      id: ready?.id || null,
      subscription_type: ready?.subscription_type || null,
      status: ready?.status || null,
    });
    return res.json({
      success: true,
      subscription: sanitizeSubscriptionForClient(ready),
      created: true,
    });
  } catch (err) {
    console.error('[users/register-regular] unexpected:', err);
    return res.status(500).json({ success: false, error: err?.message || 'Unexpected error' });
  }
});

// ---------------------------------------------------------------------------
// משווקי פרויקטים — agency teams (manager issues a join code, marketers join it)
// ---------------------------------------------------------------------------

const AGENCY_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const AGENCY_MEMBER_SELECT =
  'id, email, name, business_name, contact_person_name, broker_office_name, subscription_type, ' +
  'profile_picture_url, company_logo_url, subscriber_number, marketer_plan, ' +
  'marketer_seat_limit, parent_subscription_id, status, created_at';

// Managing an agency (codes, team list) needs proof of sign-in: ids and e-mails are public.
// The token is part of the signed-in manager's subscription object. Its signature covers
// the password hash, so changing the password ends it.
const AGENCY_TOKEN_TTL_MS = 180 * 24 * 60 * 60 * 1000;

function agencyTokenSignature(subscriptionId, exp, passwordHash) {
  const key = crypto
    .createHash('sha256')
    .update(`agency-manager:${process.env.REGULAR_EMAIL_CODE_SECRET || supabaseKey || ''}`)
    .digest();
  return crypto
    .createHmac('sha256', key)
    .update(`${subscriptionId}|${exp}|${passwordHash}`)
    .digest('hex');
}

/** Reply for the account's own sign-in only, never for public profile reads. */
function signedInSubscriptionForClient(row) {
  const safe = sanitizeSubscriptionForClient(row);
  if (!row?.password_hash || !managerCanRunAgency(row)) return safe;
  const exp = Date.now() + AGENCY_TOKEN_TTL_MS;
  return {
    ...safe,
    agency_token: `${row.id}.${exp}.${agencyTokenSignature(row.id, exp, row.password_hash)}`,
  };
}

/** The signed-in manager's row, or null after answering the request. */
async function requireAgencyManager(req, res) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const [id, exp, signature] = token.split('.');
  if (AGENCY_UUID_RE.test(id || '') && /^\d+$/.test(exp || '') && signature && Number(exp) > Date.now()) {
    const {data, error} = await supabase
      .from('subscriptions')
      .select(`${AGENCY_MEMBER_SELECT}, password_hash`)
      .eq('id', id)
      .maybeSingle();
    if (error) throw error;
    if (data?.password_hash) {
      const expected = Buffer.from(agencyTokenSignature(data.id, exp, data.password_hash));
      const given = Buffer.from(signature);
      if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) {
        if (managerCanRunAgency(data)) return data;
        res.status(403).json({success: false, error: 'אין הרשאה לנהל סוכנות'});
        return null;
      }
    }
  }
  res.status(401).json({
    success: false,
    code: 'SIGN_IN_AGAIN',
    error: 'כדי לנהל את הסוכנות יש להתנתק ולהתחבר מחדש',
  });
  return null;
}

function managerCanRunAgency(row) {
  if (!row) return false;
  if (String(row.subscription_type || '') !== 'project_marketer') return false;
  if (row.status !== 'verified' && row.status !== 'active') return false;
  return Number(row.marketer_seat_limit) > 0;
}

function generateAgencyCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) out += chars[bytes[i] % chars.length];
  return out;
}

async function countAgencyMembers(managerId) {
  const {count, error} = await supabase
    .from('subscriptions')
    .select('id', {count: 'exact', head: true})
    .eq('parent_subscription_id', managerId);
  if (error) throw error;
  return count || 0;
}

// GET /api/agency/join-code — the signed-in manager's active code.
app.get('/api/agency/join-code', async (req, res) => {
  try {
    const manager = await requireAgencyManager(req, res);
    if (!manager) return;
    const {data, error} = await supabase
      .from('agency_join_codes')
      .select('code, created_at, expires_at, is_active')
      .eq('manager_subscription_id', manager.id)
      .eq('is_active', true)
      .order('created_at', {ascending: false})
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    return res.json({
      success: true,
      code: data?.code || null,
      seatLimit: manager.marketer_seat_limit,
      memberCount: await countAgencyMembers(manager.id),
    });
  } catch (err) {
    console.error('GET /api/agency/join-code:', err);
    return res.status(500).json({success: false, error: err.message});
  }
});

// POST /api/agency/join-code — issue a fresh code (deactivates previous ones).
app.post('/api/agency/join-code', async (req, res) => {
  try {
    const manager = await requireAgencyManager(req, res);
    if (!manager) return;
    await supabase
      .from('agency_join_codes')
      .update({is_active: false})
      .eq('manager_subscription_id', manager.id)
      .eq('is_active', true);

    let inserted = null;
    for (let attempt = 0; attempt < 5 && !inserted; attempt += 1) {
      const {data, error} = await supabase
        .from('agency_join_codes')
        .insert({code: generateAgencyCode(), manager_subscription_id: manager.id})
        .select('code, created_at')
        .single();
      if (!error) {
        inserted = data;
      } else if (error.code !== '23505') {
        throw error;
      }
    }
    if (!inserted) {
      return res.status(500).json({success: false, error: 'יצירת קוד נכשלה, נסה שוב'});
    }
    return res.json({
      success: true,
      code: inserted.code,
      seatLimit: manager.marketer_seat_limit,
      memberCount: await countAgencyMembers(manager.id),
    });
  } catch (err) {
    console.error('POST /api/agency/join-code:', err);
    return res.status(500).json({success: false, error: err.message});
  }
});

// POST /api/agency/replacement-code — issue a single-use 24-hour code for one member.
app.post('/api/agency/replacement-code', async (req, res) => {
  try {
    const manager = await requireAgencyManager(req, res);
    if (!manager) return;

    const targetId = String(req.body?.target_subscription_id || '').trim();
    if (!AGENCY_UUID_RE.test(targetId)) {
      return res.status(400).json({success: false, error: 'מזהה המשווק אינו תקין'});
    }
    const {data: target, error: targetErr} = await supabase
      .from('subscriptions')
      .select(AGENCY_MEMBER_SELECT)
      .eq('id', targetId)
      .eq('parent_subscription_id', manager.id)
      .eq('subscription_type', 'project_marketer')
      .maybeSingle();
    if (targetErr) throw targetErr;
    if (!target) {
      return res.status(404).json({
        success: false,
        error: 'המשווק לא נמצא תחת מנהל זה',
      });
    }

    await supabase
      .from('agency_marketer_replacement_codes')
      .update({is_active: false})
      .eq('target_subscription_id', target.id)
      .eq('is_active', true);

    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    let inserted = null;
    for (let attempt = 0; attempt < 8 && !inserted; attempt += 1) {
      const code = generateAgencyCode();
      const {data: joinCollision, error: collisionErr} = await supabase
        .from('agency_join_codes')
        .select('id')
        .eq('code', code)
        .limit(1)
        .maybeSingle();
      if (collisionErr) throw collisionErr;
      if (joinCollision) continue;

      const {data, error} = await supabase
        .from('agency_marketer_replacement_codes')
        .insert({
          code,
          manager_subscription_id: manager.id,
          target_subscription_id: target.id,
          expires_at: expiresAt,
        })
        .select('code, created_at, expires_at')
        .single();
      if (!error) inserted = data;
      else if (error.code !== '23505') throw error;
    }
    if (!inserted) {
      return res.status(500).json({
        success: false,
        error: 'יצירת קוד ההחלפה נכשלה, נסה שוב',
      });
    }
    return res.json({
      success: true,
      code: inserted.code,
      expires_at: inserted.expires_at,
      member: sanitizeSubscriptionForClient(target),
    });
  } catch (err) {
    console.error('POST /api/agency/replacement-code:', err);
    return res.status(500).json({success: false, error: err.message});
  }
});

// POST /api/agency/join — marketer signs up under an existing agency using a code.
app.post('/api/agency/join', async (req, res) => {
  try {
    const body = req.body || {};
    const code = String(body.code || '').trim().toUpperCase();
    const emailNorm = normalizeSubscriptionEmail(body.email);
    const password = String(body.password || '');
    const name = body.name != null && String(body.name).trim() ? String(body.name).trim() : null;

    if (!code) return res.status(400).json({success: false, error: 'נדרש קוד הצטרפות'});
    if (!isValidSubscriptionEmail(emailNorm)) {
      return res.status(400).json({success: false, error: 'כתובת מייל לא תקינה'});
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({
        success: false,
        error: `הסיסמה חייבת להכיל לפחות ${MIN_PASSWORD_LENGTH} תווים`,
      });
    }

    // Replacement codes preserve the existing subscription UUID, so ads, posts,
    // stories, follows and all UUID-owned records stay attached. The RPC also
    // atomically moves legacy email-keyed chat rows to the new login.
    const {data: replacementCode, error: replacementLookupErr} = await supabase
      .from('agency_marketer_replacement_codes')
      .select('id, manager_subscription_id')
      .eq('code', code)
      .limit(1)
      .maybeSingle();
    if (replacementLookupErr) throw replacementLookupErr;
    if (replacementCode) {
      const {data: replacingManager, error: replacingManagerErr} = await supabase
        .from('subscriptions')
        .select(AGENCY_MEMBER_SELECT)
        .eq('id', replacementCode.manager_subscription_id)
        .maybeSingle();
      if (replacingManagerErr) throw replacingManagerErr;
      if (!managerCanRunAgency(replacingManager)) {
        return res.status(403).json({success: false, error: 'הסוכנות אינה פעילה'});
      }
      const {data: redeemed, error: redeemErr} = await supabase.rpc(
        'redeem_agency_marketer_replacement',
        {
          p_code: code,
          p_new_email: emailNorm,
          p_new_name: name,
          p_new_password_hash: hashPassword(password),
          p_new_phone:
            body.phone != null && String(body.phone).trim()
              ? String(body.phone).trim()
              : null,
        },
      );
      if (redeemErr) {
        const message = String(redeemErr.message || '');
        if (message.includes('REPLACEMENT_CODE_EXPIRED')) {
          return res.status(410).json({success: false, error: 'תוקף קוד ההחלפה פג'});
        }
        if (message.includes('REPLACEMENT_CODE_INVALID')) {
          return res.status(404).json({
            success: false,
            error: 'קוד ההחלפה אינו פעיל או שכבר נעשה בו שימוש',
          });
        }
        if (message.includes('REPLACEMENT_EMAIL_IN_USE') || redeemErr.code === '23505') {
          return registrationEmailTakenResponse(res);
        }
        if (message.includes('REPLACEMENT_TARGET_INVALID')) {
          return res.status(409).json({
            success: false,
            error: 'המשווק אינו זמין להחלפה. צור קוד חדש מניהול משווקים',
          });
        }
        console.error('Replacement redemption RPC:', redeemErr);
        return res.status(409).json({
          success: false,
          error: 'לא ניתן להשלים את החלפת המשווק',
        });
      }

      const replacement = Array.isArray(redeemed) ? redeemed[0] : redeemed;
      const targetId = replacement?.target_subscription_id;
      const managerId = replacement?.manager_subscription_id;
      const [{data: updated, error: updatedErr}, {data: manager, error: managerErr}] =
        await Promise.all([
          supabase.from('subscriptions').select('*').eq('id', targetId).single(),
          supabase
            .from('subscriptions')
            .select(AGENCY_MEMBER_SELECT)
            .eq('id', managerId)
            .single(),
        ]);
      if (updatedErr) throw updatedErr;
      if (managerErr) throw managerErr;
      return res.json({
        success: true,
        replaced: true,
        subscription: sanitizeSubscriptionForClient(updated),
        agency: {
          id: manager.id,
          name: manager.business_name || manager.name || null,
        },
      });
    }

    const {data: codeRow, error: codeErr} = await supabase
      .from('agency_join_codes')
      .select('id, manager_subscription_id, is_active, expires_at')
      .eq('code', code)
      .eq('is_active', true)
      .maybeSingle();
    if (codeErr) throw codeErr;
    if (!codeRow) {
      return res.status(404).json({success: false, error: 'קוד ההצטרפות לא נמצא או שאינו פעיל'});
    }
    if (codeRow.expires_at && new Date(codeRow.expires_at) < new Date()) {
      return res.status(410).json({success: false, error: 'תוקף קוד ההצטרפות פג'});
    }

    const {data: manager, error: mgrErr} = await supabase
      .from('subscriptions')
      .select(AGENCY_MEMBER_SELECT)
      .eq('id', codeRow.manager_subscription_id)
      .maybeSingle();
    if (mgrErr) throw mgrErr;
    if (!managerCanRunAgency(manager)) {
      return res.status(403).json({success: false, error: 'הסוכנות אינה פעילה'});
    }

    const memberCount = await countAgencyMembers(manager.id);
    if (memberCount >= Number(manager.marketer_seat_limit)) {
      return res.status(409).json({success: false, error: 'הסוכנות הגיעה למספר המשתמשים המרבי'});
    }

    try {
      await assertEmailAvailableForRegistration(emailNorm);
    } catch (emailErr) {
      if (emailErr.statusCode === 409) return registrationEmailTakenResponse(res);
      throw emailErr;
    }

    const {data: inserted, error: insertErr} = await supabase
      .from('subscriptions')
      .insert({
        subscription_type: 'project_marketer',
        email: emailNorm,
        name: name || emailNorm.split('@')[0],
        phone:
          body.phone != null && String(body.phone).trim()
            ? String(body.phone).trim()
            : null,
        mobile_phone:
          body.phone != null && String(body.phone).trim()
            ? String(body.phone).trim()
            : null,
        business_name: manager.business_name || null,
        company_logo_url: manager.company_logo_url || manager.profile_picture_url || null,
        profile_picture_url:
          manager.profile_picture_url || manager.company_logo_url || null,
        parent_subscription_id: manager.id,
        marketer_plan: 'single',
        password_hash: hashPassword(password),
        status: 'verified',
        verified_at: new Date().toISOString(),
        subscriber_number: await generateUniqueSubscriberNumber(),
        access_expires_at: addMonths(new Date(), BASE_ACCESS_MONTHS).toISOString(),
        max_published_listings: DEFAULT_MONTHLY_LISTING_QUOTA,
      })
      .select('*')
      .single();
    if (insertErr) {
      if (isUniqueEmailViolation(insertErr)) return registrationEmailTakenResponse(res);
      throw insertErr;
    }

    return res.json({
      success: true,
      subscription: sanitizeSubscriptionForClient(inserted),
      agency: {
        id: manager.id,
        name: manager.business_name || manager.name || null,
      },
    });
  } catch (err) {
    console.error('POST /api/agency/join:', err);
    return res.status(500).json({success: false, error: err.message});
  }
});

// GET /api/agency/members — the signed-in manager's team.
app.get('/api/agency/members', async (req, res) => {
  try {
    const manager = await requireAgencyManager(req, res);
    if (!manager) return;
    const {data, error} = await supabase
      .from('subscriptions')
      .select(AGENCY_MEMBER_SELECT)
      .eq('parent_subscription_id', manager.id)
      .order('created_at', {ascending: true});
    if (error) throw error;
    return res.json({
      success: true,
      members: (data || []).map(sanitizeSubscriptionForClient),
      seatLimit: manager.marketer_seat_limit,
    });
  } catch (err) {
    console.error('GET /api/agency/members:', err);
    return res.status(500).json({success: false, error: err.message});
  }
});

function getGoogleClientIds() {
  return String(process.env.GOOGLE_CLIENT_IDS || process.env.GOOGLE_CLIENT_ID || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

async function generateUniqueSubscriberNumber() {
  let subscriberNumber;
  let isUnique = false;
  let attempts = 0;
  const maxAttempts = 10;
  while (!isUnique && attempts < maxAttempts) {
    subscriberNumber = Math.floor(100000000 + Math.random() * 900000000).toString();
    const { data: existing } = await supabase
      .from('subscriptions')
      .select('id')
      .eq('subscriber_number', subscriberNumber)
      .maybeSingle();
    if (!existing) isUnique = true;
    attempts += 1;
  }
  if (!isUnique) {
    subscriberNumber = (Date.now() % 900000000 + 100000000).toString();
  }
  return subscriberNumber;
}

/** Fill missing regular-user fields (subscriber #, access window, quota, verified). */
async function ensureRegularUserReady(subscription, extras = {}) {
  if (!subscription?.id) return subscription;
  const updates = {};
  for (const [key, value] of Object.entries(extras || {})) {
    if (value !== undefined) updates[key] = value;
  }
  if (!subscription.subscriber_number && !updates.subscriber_number) {
    updates.subscriber_number = await generateUniqueSubscriberNumber();
  }
  if (!subscription.access_expires_at && !updates.access_expires_at) {
    updates.access_expires_at = addMonths(new Date(), BASE_ACCESS_MONTHS).toISOString();
  }
  if (!subscription.verified_at && !updates.verified_at) {
    updates.verified_at = new Date().toISOString();
  }
  if (subscription.status !== 'verified') {
    updates.status = 'verified';
  }
  if (
    subscription.max_published_listings == null &&
    updates.max_published_listings == null
  ) {
    updates.max_published_listings = DEFAULT_MONTHLY_LISTING_QUOTA;
  }
  if (String(subscription.subscription_type || '') !== 'user') {
    updates.subscription_type = 'user';
  }
  if (Object.keys(updates).length === 0) return subscription;

  updates.updated_at = new Date().toISOString();
  const { data, error } = await supabase
    .from('subscriptions')
    .update(updates)
    .eq('id', subscription.id)
    .select('*')
    .single();
  if (error) {
    console.warn('[ensureRegularUserReady]', error.message);
    return subscription;
  }
  return data || subscription;
}

async function verifyGoogleIdToken(idToken) {
  const token = String(idToken || '').trim();
  if (!token) {
    throw new Error('Missing Google ID token');
  }
  const res = await fetch(
    `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(token)}`,
  );
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(payload?.error_description || payload?.error || 'Invalid Google token');
  }
  const allowed = getGoogleClientIds();
  if (allowed.length > 0 && !allowed.includes(String(payload.aud || ''))) {
    throw new Error('Google token audience mismatch');
  }
  const email = payload.email ? String(payload.email).trim().toLowerCase() : '';
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Google account has no valid email');
  }
  const verified =
    payload.email_verified === true ||
    payload.email_verified === 'true' ||
    payload.email_verified === 1 ||
    payload.email_verified === '1';
  if (!verified) {
    throw new Error('Google email is not verified');
  }
  return {
    email,
    name: payload.name ? String(payload.name).trim() : null,
    picture: payload.picture ? String(payload.picture).trim() : null,
    sub: payload.sub ? String(payload.sub) : null,
  };
}

function getAppleClientIds() {
  const fromEnv = String(
    process.env.APPLE_CLIENT_IDS || process.env.APPLE_BUNDLE_ID || '',
  )
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  // iOS bundle ids of this app: app.pi2701.com is the App Store Connect app
  // (TestFlight builds from 1.0.11 on); com.pi.frontend is older builds.
  const builtIn = ['app.pi2701.com', 'com.pi.frontend'];
  return [...new Set([...fromEnv, ...builtIn])];
}

let appleJosePromise = null;
async function loadJose() {
  if (!appleJosePromise) {
    // jose v5+ is ESM-only; dynamic import works from CommonJS on Vercel/Node.
    appleJosePromise = import('jose');
  }
  return appleJosePromise;
}

let appleJwks = null;
async function getAppleJwks() {
  if (!appleJwks) {
    const {createRemoteJWKSet} = await loadJose();
    appleJwks = createRemoteJWKSet(
      new URL('https://appleid.apple.com/auth/keys'),
    );
  }
  return appleJwks;
}

async function verifyAppleIdToken(idToken) {
  const token = String(idToken || '').trim();
  if (!token) {
    throw new Error('Missing Apple identity token');
  }
  const {jwtVerify} = await loadJose();
  const audiences = getAppleClientIds();
  let payload;
  try {
    ({payload} = await jwtVerify(token, await getAppleJwks(), {
      issuer: 'https://appleid.apple.com',
      audience: audiences.length === 1 ? audiences[0] : audiences,
    }));
  } catch (err) {
    throw new Error(err?.message || 'Invalid Apple token');
  }
  const sub = payload.sub ? String(payload.sub) : '';
  if (!sub) {
    throw new Error('Apple token missing subject');
  }
  const email = payload.email ? String(payload.email).trim().toLowerCase() : '';
  const emailVerified =
    payload.email_verified === true ||
    payload.email_verified === 'true' ||
    payload.email_verified === 1 ||
    payload.email_verified === '1' ||
    // Apple private-relay emails are treated as verified when present.
    Boolean(email);
  if (email && !emailVerified) {
    throw new Error('Apple email is not verified');
  }
  return {
    email: email || null,
    sub,
    emailVerified,
    clientId: Array.isArray(payload.aud) ? payload.aud[0] : payload.aud,
  };
}

const accountSafety = createAccountSafety({
  supabase,
  resend,
  codeSecret: process.env.REGULAR_EMAIL_CODE_SECRET || supabaseKey,
  verifyPassword,
  verifyAppleIdToken,
});
accountSafety.registerRoutes(app);

function isMissingAppleUserIdColumnError(err) {
  const msg = String((err && err.message) || err || '');
  return /apple_user_id/i.test(msg) && /does not exist|42703|schema cache|PGRST204/i.test(msg);
}

function parseBnbHostLock(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  return s === 'private' || s === 'business' ? s : null;
}

function isMissingBnbHostLockColumnError(err) {
  const msg = String((err && err.message) || err || '');
  return /bnb_host_lock/i.test(msg) && /does not exist|42703|schema cache|PGRST204/i.test(msg);
}

function isMissingHidePrivatePhoneColumnError(err) {
  const msg = String((err && err.message) || err || '');
  return /hide_private_phone/i.test(msg) && /does not exist|42703|schema cache|PGRST204/i.test(msg);
}

function withoutHidePrivatePhoneColumn(selectSql) {
  return String(selectSql).replace(/hide_private_phone,\s*/g, '');
}

function omitHidePrivatePhone(row) {
  if (!row || typeof row !== 'object') return row;
  const next = {...row};
  delete next.hide_private_phone;
  return next;
}

/**
 * Shared create/sign-in path for Google / Apple regular users.
 * providerExtras may include apple_user_id.
 */
async function upsertSocialRegularUser({
  logTag,
  emailNorm,
  appleUserId = null,
  name = null,
  phoneFromClient = null,
  businessAddress = null,
  profilePictureUrl = null,
  intent = 'register',
  providerLabel = 'Google',
  bnbHostLock = null,
}) {
  let existing = null;
  if (appleUserId) {
    const {data: byApple, error: appleErr} = await supabase
      .from('subscriptions')
      .select('*')
      .eq('apple_user_id', appleUserId)
      .limit(1)
      .maybeSingle();
    if (appleErr && !isMissingAppleUserIdColumnError(appleErr)) {
      console.error(`[${logTag}] apple lookup error:`, appleErr);
      return {
        status: 500,
        body: {success: false, error: appleErr.message},
      };
    }
    if (!appleErr) existing = byApple || null;
  }

  if (!existing && emailNorm) {
    const {data: byEmail, error: emailErr} = await supabase
      .from('subscriptions')
      .select('*')
      .ilike('email', emailNorm)
      .limit(1)
      .maybeSingle();
    if (emailErr) {
      console.error(`[${logTag}] email lookup error:`, emailErr);
      return {
        status: 500,
        body: {success: false, error: emailErr.message},
      };
    }
    existing = byEmail || null;
    }

    if (existing) {
    const existingType = String(existing.subscription_type || '').trim();
    if (existingType && existingType !== 'user') {
      return {
        status: 409,
        body: {
          success: false,
          error: EMAIL_ALREADY_REGISTERED_HE,
          code: 'EMAIL_ALREADY_EXISTS',
        },
      };
    }

    const extras = {};
    if (name && !existing.name) extras.name = name;
    if (phoneFromClient && !existing.phone) extras.phone = phoneFromClient;
    if (businessAddress && !existing.business_address) {
      extras.business_address = businessAddress;
    }
      if (profilePictureUrl && !existing.profile_picture_url) {
      extras.profile_picture_url = profilePictureUrl;
    }
    if (appleUserId && !existing.apple_user_id) {
      extras.apple_user_id = appleUserId;
    }
    if (emailNorm && !existing.email) extras.email = emailNorm;

    let ready = await ensureRegularUserReady(existing, extras);
    // If apple_user_id column is missing, the whole update is skipped — retry without it.
    if (extras.apple_user_id && ready === existing) {
      const {apple_user_id: _drop, ...withoutApple} = extras;
      ready = await ensureRegularUserReady(existing, withoutApple);
    }

    console.log(`[${logTag}] existing regular user signed in`, {
      id: ready?.id || null,
    });
    return {
      status: 200,
      body: {
          success: true,
        subscription: sanitizeSubscriptionForClient(ready),
          created: false,
      },
    };
  }

  if (!emailNorm) {
    return {
      status: 400,
      body: {
        success: false,
        error:
          intent === 'login'
            ? 'לא נמצא חשבון. אנא הירשם תחילה עם Apple (בפעם הראשונה נדרש מייל).'
            : 'Apple לא החזיר כתובת מייל. אפשר שיתוף מייל או נסה שוב.',
      },
    };
  }

  // Apple sign-up must work without asking for anything Apple didn't provide.
  if (!phoneFromClient && (intent === 'login' || !appleUserId)) {
    if (intent === 'login') {
      return {
        status: 404,
        body: {
          success: false,
          error: 'לא נמצא חשבון עם המייל הזה. אנא הירשם תחילה.',
        },
      };
    }
    return {
      status: 400,
      body: {
        success: false,
        error: `אנא הזן מספר טלפון לפני ההרשמה עם ${providerLabel}`,
      },
    };
    }

    const insertRow = {
      subscription_type: 'user',
      email: emailNorm,
      name,
    phone: phoneFromClient,
    business_address: businessAddress,
      profile_picture_url: profilePictureUrl,
      status: 'verified',
      verified_at: new Date().toISOString(),
    subscriber_number: await generateUniqueSubscriberNumber(),
    access_expires_at: addMonths(new Date(), BASE_ACCESS_MONTHS).toISOString(),
    max_published_listings: DEFAULT_MONTHLY_LISTING_QUOTA,
    };
  if (appleUserId) insertRow.apple_user_id = appleUserId;
  const socialBnbHostLock = parseBnbHostLock(bnbHostLock);
  if (socialBnbHostLock) insertRow.bnb_host_lock = socialBnbHostLock;

  let {data: inserted, error: insertErr} = await supabase
      .from('subscriptions')
      .insert(insertRow)
      .select('*')
      .single();

  if (insertErr && isMissingAppleUserIdColumnError(insertErr) && insertRow.apple_user_id) {
    delete insertRow.apple_user_id;
    ({data: inserted, error: insertErr} = await supabase
      .from('subscriptions')
      .insert(insertRow)
      .select('*')
      .single());
  }

  if (insertErr && isMissingBnbHostLockColumnError(insertErr) && insertRow.bnb_host_lock) {
    delete insertRow.bnb_host_lock;
    ({data: inserted, error: insertErr} = await supabase
      .from('subscriptions')
      .insert(insertRow)
      .select('*')
      .single());
  }

    if (insertErr) {
    console.error(`[${logTag}] insert error:`, insertErr);
    if (isUniqueEmailViolation(insertErr)) {
      const {data: raced} = await supabase
        .from('subscriptions')
        .select('*')
        .ilike('email', emailNorm)
        .limit(1)
        .maybeSingle();
      if (raced && String(raced.subscription_type || '') === 'user') {
        const readyRaced = await ensureRegularUserReady(raced, {
          phone: phoneFromClient && !raced.phone ? phoneFromClient : undefined,
          name: name && !raced.name ? name : undefined,
          business_address:
            businessAddress && !raced.business_address
              ? businessAddress
              : undefined,
          profile_picture_url:
            profilePictureUrl && !raced.profile_picture_url
              ? profilePictureUrl
              : undefined,
          apple_user_id:
            appleUserId && !raced.apple_user_id ? appleUserId : undefined,
        });
        return {
          status: 200,
          body: {
            success: true,
            subscription: sanitizeSubscriptionForClient(readyRaced),
            created: false,
          },
        };
      }
      return {
        status: 409,
        body: {
          success: false,
          error: EMAIL_ALREADY_REGISTERED_HE,
          code: 'EMAIL_ALREADY_EXISTS',
        },
      };
    }
    return {
      status: 500,
      body: {success: false, error: insertErr.message},
    };
  }

  const ready = await ensureRegularUserReady(inserted);
  console.log(`[${logTag}] created new subscription`, {
    id: ready?.id || null,
  });
  return {
    status: 200,
    body: {
      success: true,
      subscription: sanitizeSubscriptionForClient(ready),
      created: true,
    },
  };
}

function parseSocialAuthBody(body = {}) {
  const phoneFromClient =
    body.phone != null && String(body.phone).trim()
      ? String(body.phone).trim()
      : null;
  const nameFromClient =
    body.name != null && String(body.name).trim()
      ? String(body.name).trim()
      : null;
  const businessAddress =
    body.business_address != null && String(body.business_address).trim()
      ? String(body.business_address).trim()
      : body.businessAddress != null && String(body.businessAddress).trim()
        ? String(body.businessAddress).trim()
        : null;
  const intent =
    String(body.intent || body.mode || 'register').trim().toLowerCase() ===
    'login'
      ? 'login'
      : 'register';
  const bnbHostLock = parseBnbHostLock(body.bnb_host_lock ?? body.bnbHostLock);
  return {phoneFromClient, nameFromClient, businessAddress, intent, bnbHostLock};
}

// POST /api/auth/google – verify Google ID token; create or sign in regular user
app.post('/api/auth/google', async (req, res) => {
  try {
    const idToken = req.body?.id_token || req.body?.idToken;
    const {
      phoneFromClient,
      nameFromClient,
      businessAddress,
      intent,
      bnbHostLock,
    } = parseSocialAuthBody(req.body || {});

    let googleUser;
    try {
      googleUser = await verifyGoogleIdToken(idToken);
    } catch (verifyErr) {
      console.warn('[auth/google] token verify failed:', verifyErr.message);
      return res.status(401).json({success: false, error: verifyErr.message});
    }

    const result = await upsertSocialRegularUser({
      logTag: 'auth/google',
      emailNorm: googleUser.email,
      name: nameFromClient || googleUser.name || null,
      phoneFromClient,
      businessAddress,
      profilePictureUrl: googleUser.picture || null,
      intent,
      providerLabel: 'Google',
      bnbHostLock,
    });
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error('[auth/google] unexpected:', err);
    return res.status(500).json({success: false, error: err?.message || 'Unexpected error'});
  }
});

// POST /api/auth/apple – verify Apple identity token; create or sign in regular user
app.post('/api/auth/apple', async (req, res) => {
  try {
    const idToken =
      req.body?.identity_token ||
      req.body?.identityToken ||
      req.body?.id_token ||
      req.body?.idToken;
    const {
      phoneFromClient,
      nameFromClient,
      businessAddress,
      intent,
      bnbHostLock,
    } = parseSocialAuthBody(req.body || {});

    let appleUser;
    try {
      appleUser = await verifyAppleIdToken(idToken);
    } catch (verifyErr) {
      console.warn('[auth/apple] token verify failed:', verifyErr.message);
      return res.status(401).json({success: false, error: verifyErr.message});
    }

    const result = await upsertSocialRegularUser({
      logTag: 'auth/apple',
      emailNorm: appleUser.email,
      appleUserId: appleUser.sub,
      name: nameFromClient || null,
      phoneFromClient,
      businessAddress,
      profilePictureUrl: null,
      intent,
      providerLabel: 'Apple',
      bnbHostLock,
    });
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error('[auth/apple] unexpected:', err);
    return res.status(500).json({success: false, error: err?.message || 'Unexpected error'});
  }
});

// Get subscription by ID – same fields as listings builder so description and all subscription fields are returned
const SUBSCRIPTION_SELECT =
  'id, email, name, subscription_type, status, subscriber_number, ' +
  'business_name, contact_person_name, company_id, office_phone, mobile_phone, virtual_phone, hide_private_phone, company_website, ' +
  'brokerage_license_number, broker_office_name, dealer_number, business_address, ' +
  'profile_picture_url, directory_cover_url, directory_video_crop, company_logo_url, video_url, additional_images_urls, ' +
  'specializations, activity_regions, types, description, phone, ' +
  'block_exclusive_offers, block_collab_offers, block_relevant_post_updates, ' +
  'marketer_plan, marketer_seat_limit, parent_subscription_id, ' +
  'company_plan, ' +
  'bnb_host_lock, ' +
  'created_at, updated_at';

function subscriptionSelectWithoutBnbHostLock() {
  return SUBSCRIPTION_SELECT.replace('bnb_host_lock, ', '');
}

async function querySubscriptionsSelect(applyFilters) {
  let select = SUBSCRIPTION_SELECT;
  let result = await applyFilters(supabase.from('subscriptions').select(select));
  if (result.error && isMissingBnbHostLockColumnError(result.error)) {
    select = subscriptionSelectWithoutBnbHostLock();
    result = await applyFilters(supabase.from('subscriptions').select(select));
  }
  if (result.error && isMissingHidePrivatePhoneColumnError(result.error)) {
    select = withoutHidePrivatePhoneColumn(select);
    result = await applyFilters(supabase.from('subscriptions').select(select));
  }
  return result;
}

const CHAT_OFFER_PREFERENCE_FIELDS = [
  'block_exclusive_offers',
  'block_collab_offers',
  'block_relevant_post_updates',
];

function isMissingBlockOffersColumnError(err) {
  const msg = String((err && err.message) || (err && err.details) || err || '');
  const code = String((err && err.code) || '');
  return (
    (/block_exclusive_offers/i.test(msg) ||
      /block_collab_offers/i.test(msg) ||
      /block_relevant_post_updates/i.test(msg)) &&
    (/does not exist/i.test(msg) ||
      /42703/i.test(msg) ||
      /undefined column/i.test(msg) ||
      /schema cache/i.test(msg) ||
      /PGRST204/i.test(code))
  );
}

async function loadReceiverOfferBlocks(receiverEmail) {
  const email = normEmail(receiverEmail);
  if (!email) {
    return { blockExclusive: false, blockCollab: false };
  }
  const { data, error } = await supabase
    .from('subscriptions')
    .select('block_exclusive_offers, block_collab_offers')
    .ilike('email', email)
    .maybeSingle();
  if (error) {
    if (isMissingBlockOffersColumnError(error)) {
      return { blockExclusive: false, blockCollab: false };
    }
    console.warn('[chat] loadReceiverOfferBlocks:', error.message);
    return { blockExclusive: false, blockCollab: false };
  }
  return {
    blockExclusive: data?.block_exclusive_offers === true,
    blockCollab: data?.block_collab_offers === true,
  };
}

async function assertReceiverAllowsOffer(receiverEmail, offerKind) {
  if (!offerKind) return null;
  const blocks = await loadReceiverOfferBlocks(receiverEmail);
  if (offerKind === 'exclusive' && blocks.blockExclusive) {
    return 'המשתמש הזה חסם הצעות לבלעדיות';
  }
  if (offerKind === 'collab' && blocks.blockCollab) {
    return 'המשתמש הזה חסם הצעות לשת"פ';
  }
  return null;
}
app.get('/api/subscription/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const { data: subscription, error } = await querySubscriptionsSelect(q =>
      q.eq('id', id).single(),
    );

    if (error || !subscription) {
      return res.status(200).json({
        success: false,
        subscription: null
      });
    }

    if (process.env.NODE_ENV !== 'production') {
      console.log('[GET /api/subscription/:id] id=', id, 'description=', subscription.description != null ? `"${String(subscription.description).slice(0, 50)}..."` : subscription.description);
    }
    res.json({
      success: true,
      subscription: { ...subscription, demo_star_rating: demoStarRating(subscription) }
    });

  } catch (error) {
    console.error('Error fetching subscription:', error);
    res.status(500).json({ 
      success: false, 
      error: error.message 
    });
  }
});

const STORY_ACTIVE_MS = 24 * 60 * 60 * 1000;

function storyActiveCutoffIso() {
  return new Date(Date.now() - STORY_ACTIVE_MS).toISOString();
}

function normalizeMediaUrl(url) {
  const s = url != null ? String(url).trim() : '';
  return s || null;
}

/**
 * Bound story-table growth. Feed already hides rows older than 24h.
 * Keep 24h–7d rows so ensureProfileVideoStory can see that a URL already
 * had a story window and must not resurrect it after expiry.
 */
async function purgeExpiredStories(supabaseClient = supabase) {
  const hardCutoff = new Date(Date.now() - 7 * STORY_ACTIVE_MS).toISOString();
  try {
    const { error, count } = await supabaseClient
      .from('stories')
      .delete({ count: 'exact' })
      .lt('created_at', hardCutoff);
    if (error) {
      console.error('[purgeExpiredStories]', error.message || error);
      return { deleted: 0, error: error.message };
    }
    return { deleted: count || 0 };
  } catch (err) {
    console.error('[purgeExpiredStories]', err);
    return { deleted: 0, error: err?.message };
  }
}

/** Create a 24h story slide for a newly uploaded profile intro video.
 * Idempotent while active. Will not open another window for the same media_url
 * after the previous 24h slide expired (prevents rings from "coming back").
 */
async function ensureProfileVideoStory(supabaseClient, subscriptionId, videoUrl) {
  const subId = String(subscriptionId || '').trim();
  const url = normalizeMediaUrl(videoUrl);
  if (!subId || !url) return null;

  const cutoff = storyActiveCutoffIso();
  try {
    // Include recently expired rows (kept until hard purge at 7d) so the same
    // profile video cannot be mirrored again after its 24h window.
    const { data: prior } = await supabaseClient
      .from('stories')
      .select('id, media_url, created_at')
      .eq('subscription_id', subId)
      .order('created_at', { ascending: false })
      .limit(50);

    const sameUrl = (prior || []).filter(
      (row) => normalizeMediaUrl(row.media_url) === url,
    );
    const active = sameUrl.find(
      (row) => new Date(row.created_at).getTime() >= Date.parse(cutoff),
    );
    if (active) return active;
    if (sameUrl.length > 0) {
      // Same file already had a story window — do not resurrect after expiry.
      return null;
    }

    const { data: inserted, error } = await supabaseClient
      .from('stories')
      .insert([{ subscription_id: subId, media_url: url }])
      .select()
      .single();
    if (error) {
      console.error('[ensureProfileVideoStory]', error);
      return null;
    }
    if (inserted?.id && muxVideo.isVideoUrl(url)) {
      muxVideo.scheduleVideoProcessing(
        supabaseClient,
        'story',
        inserted.id,
        url,
      );
    }
    return inserted;
  } catch (err) {
    console.error('[ensureProfileVideoStory]', err);
    return null;
  }
}

/** Remove active story slides that mirrored a profile video URL. */
async function removeProfileVideoStories(
  supabaseClient,
  subscriptionId,
  videoUrl,
) {
  const subId = String(subscriptionId || '').trim();
  const url = normalizeMediaUrl(videoUrl);
  if (!subId || !url) return { deleted: 0 };

  const cutoff = storyActiveCutoffIso();
  try {
    const { data: rows, error } = await supabaseClient
      .from('stories')
      .select('id, media_url')
      .eq('subscription_id', subId)
      .gte('created_at', cutoff);
    if (error) {
      console.error('[removeProfileVideoStories]', error);
      return { deleted: 0 };
    }
    const matching = (rows || []).filter(
      (row) => normalizeMediaUrl(row.media_url) === url,
    );
    let deleted = 0;
    for (const row of matching) {
      const { error: delErr } = await supabaseClient
        .from('stories')
        .delete()
        .eq('id', row.id);
      if (!delErr) deleted += 1;
    }
    return { deleted };
  } catch (err) {
    console.error('[removeProfileVideoStories]', err);
    return { deleted: 0 };
  }
}

/** If profile video changed, update matching active story rows (same URL, still within 24h). */
async function syncActiveStoriesWithOldProfileVideo(
  supabaseClient,
  subscriptionId,
  oldVideoUrl,
  newVideoUrl,
) {
  const oldUrl = normalizeMediaUrl(oldVideoUrl);
  const newUrl = normalizeMediaUrl(newVideoUrl);
  if (!oldUrl || !newUrl || oldUrl === newUrl) return { updated: 0 };

  const storyCutoff = storyActiveCutoffIso();
  const subId = String(subscriptionId).trim();

  try {
    const { data: rows, error } = await supabaseClient
      .from('stories')
      .select('id, media_url')
      .eq('subscription_id', subId)
      .gte('created_at', storyCutoff);

    if (error) {
      console.error('[syncActiveStoriesWithOldProfileVideo]', error);
      return { updated: 0, error: error.message };
    }

    const matching = (rows || []).filter(
      (row) => normalizeMediaUrl(row.media_url) === oldUrl,
    );
    if (matching.length === 0) return { updated: 0 };

    let updated = 0;
    for (const row of matching) {
      const storyUpdates = {
        media_url: newUrl,
        media_hls_url: null,
        mux_asset_id: null,
        mux_playback_id: null,
        video_status: muxVideo.isVideoUrl(newUrl) ? 'processing' : null,
      };
      const { error: upErr } = await supabaseClient
        .from('stories')
        .update(storyUpdates)
        .eq('id', row.id);
      if (upErr) {
        console.error(
          '[syncActiveStoriesWithOldProfileVideo] update',
          row.id,
          upErr,
        );
        continue;
      }
      updated += 1;
      if (muxVideo.isVideoUrl(newUrl)) {
        muxVideo.scheduleVideoProcessing(
          supabaseClient,
          'story',
          row.id,
          newUrl,
        );
      }
    }
    return { updated };
  } catch (err) {
    console.error('[syncActiveStoriesWithOldProfileVideo]', err);
    return { updated: 0, error: err.message };
  }
}

/**
 * When תמונה מכירתית is edited, update the existing companion story and
 * companion feed post in place. Do not delete/recreate — that duplicated
 * slides and posts on every edit.
 */
function parseAdGeneralDetails(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_) {
      return null;
    }
  }
  return null;
}

function salesImageCompanionDetails(adRecord) {
  const gd = parseAdGeneralDetails(adRecord?.general_details);
  const editor = gd?.sales_image_editor;
  const baked =
    editor?.post_text_baked === true ||
    editor?.post_text_baked === 'true' ||
    editor?.post_text_baked === 't' ||
    editor?.post_text_baked === 1;
  const sourceAdId = adRecord?.id ? String(adRecord.id).trim() : '';
  const ids = {
    post_kind: 'sales_image',
    ...(sourceAdId
      ? { source_ad_id: sourceAdId, feed_listing_id: sourceAdId }
      : {}),
  };
  const postGd = {
    ...(editor && typeof editor === 'object' ? editor : {}),
    ...ids,
  };
  const storyGd =
    baked || !editor
      ? { ...ids }
      : { ...editor, ...ids };
  return { postGd, storyGd };
}

function rowLinkedToSalesAd(row, adId) {
  const adIdStr = String(adId || '').trim();
  if (!adIdStr) return false;
  const gd = parseAdGeneralDetails(row?.general_details);
  return (
    String(gd?.source_ad_id || '').trim() === adIdStr ||
    String(gd?.feed_listing_id || '').trim() === adIdStr
  );
}

function rowMatchesSalesImageUrl(row, matchUrls, urlKeys) {
  const gd = parseAdGeneralDetails(row?.general_details);
  const kind = String(gd?.post_kind || '').trim();
  if (kind && kind !== 'sales_image') return false;
  return (urlKeys || []).some((key) => {
    const u = normalizeMediaUrl(row?.[key]);
    return u && matchUrls.has(u);
  });
}

async function syncSalesImageMirrors(
  supabaseClient,
  subscriptionId,
  oldSalesUrl,
  newSalesUrl,
  adRecord,
) {
  const oldUrl = normalizeMediaUrl(oldSalesUrl);
  const newUrl = normalizeMediaUrl(newSalesUrl);
  if (!newUrl) {
    return {storiesUpdated: 0, postsUpdated: 0};
  }

  const subId = String(subscriptionId || '').trim();
  if (!subId) return {storiesUpdated: 0, postsUpdated: 0};

  const matchUrls = new Set([newUrl]);
  if (oldUrl) matchUrls.add(oldUrl);
  const {postGd, storyGd} = salesImageCompanionDetails(adRecord);

  let storiesUpdated = 0;
  let postsUpdated = 0;

  try {
    let {data: storyRows, error: storyErr} = await supabaseClient
      .from('stories')
      .select('id, media_url, general_details')
      .eq('subscription_id', subId);
    if (storyErr && /general_details/i.test(String(storyErr.message || ''))) {
      ({data: storyRows, error: storyErr} = await supabaseClient
        .from('stories')
        .select('id, media_url')
        .eq('subscription_id', subId));
    }

    if (storyErr) {
      console.error('[syncSalesImageMirrors] stories query:', storyErr);
    } else {
      const byAd = (storyRows || []).filter((row) =>
        rowLinkedToSalesAd(row, adRecord?.id),
      );
      const matching =
        byAd.length > 0
          ? byAd
          : (storyRows || []).filter((row) =>
              rowMatchesSalesImageUrl(row, matchUrls, ['media_url']),
            );
      for (const row of matching) {
        let {error: upErr} = await supabaseClient
          .from('stories')
          .update({media_url: newUrl, general_details: storyGd})
          .eq('id', row.id);
        if (upErr && /general_details/i.test(String(upErr.message || ''))) {
          ({error: upErr} = await supabaseClient
            .from('stories')
            .update({media_url: newUrl})
            .eq('id', row.id));
        }
        if (!upErr) storiesUpdated += 1;
        else {
          console.error('[syncSalesImageMirrors] story update', row.id, upErr);
        }
      }
    }

    const {data: postRows, error: postErr} = await supabaseClient
      .from('ads')
      .select('id, main_image_url, video_url, general_details')
      .eq('subscription_id', subId)
      .eq('feed_post', true);

    if (postErr) {
      console.error('[syncSalesImageMirrors] posts query:', postErr);
    } else {
      const postsByAd = (postRows || []).filter((row) =>
        rowLinkedToSalesAd(row, adRecord?.id),
      );
      const matchingPosts =
        postsByAd.length > 0
          ? postsByAd
          : (postRows || []).filter((row) =>
              rowMatchesSalesImageUrl(row, matchUrls, [
                'main_image_url',
                'video_url',
              ]),
            );
      for (const row of matchingPosts) {
        const matchedImage = matchUrls.has(
          normalizeMediaUrl(row.main_image_url),
        );
        const updates = matchedImage
          ? {main_image_url: newUrl, general_details: postGd}
          : {video_url: newUrl, general_details: postGd};
        const {error: upErr} = await supabaseClient
          .from('ads')
          .update(updates)
          .eq('id', row.id);
        if (!upErr) postsUpdated += 1;
        else {
          console.error('[syncSalesImageMirrors] post update', row.id, upErr);
        }
      }
    }
  } catch (err) {
    console.error('[syncSalesImageMirrors]', err);
  }

  return {storiesUpdated, postsUpdated};
}

function storyGeneralDetailsFeedListingId(generalDetails) {
  if (!generalDetails || typeof generalDetails !== 'object') return '';
  return String(generalDetails.feed_listing_id || '').trim();
}

/** Active companion stories for a feed post — by listing id, else legacy media URL. */
async function findActiveCompanionStoriesForListing(
  supabaseClient,
  subscriptionId,
  listingId,
  fallbackMediaUrl,
) {
  const subId = String(subscriptionId || '').trim();
  const lid = String(listingId || '').trim();
  const fallbackUrl = normalizeMediaUrl(fallbackMediaUrl);
  if (!subId || (!lid && !fallbackUrl)) {
    return { rows: [], error: null };
  }

  const storyCutoff = storyActiveCutoffIso();
  const { data: rows, error } = await supabaseClient
    .from('stories')
    .select('id, media_url, general_details')
    .eq('subscription_id', subId)
    .gte('created_at', storyCutoff);

  if (error) {
    return { rows: [], error };
  }

  if (lid) {
    const byListing = (rows || []).filter(
      (row) => storyGeneralDetailsFeedListingId(row.general_details) === lid,
    );
    if (byListing.length > 0) {
      return { rows: byListing, error: null };
    }
  }

  if (!fallbackUrl) {
    return { rows: [], error: null };
  }

  return {
    rows: (rows || []).filter(
      (row) => normalizeMediaUrl(row.media_url) === fallbackUrl,
    ),
    error: null,
  };
}

async function deleteStoryRows(supabaseClient, rows) {
  let deleted = 0;
  for (const row of rows || []) {
    const { error: delErr } = await supabaseClient
      .from('stories')
      .delete()
      .eq('id', row.id);
    if (!delErr) deleted += 1;
    else console.error('[deleteStoryRows] delete', row.id, delErr);
  }
  return deleted;
}

/** Remove active (≤24h) story slides linked to a feed-post listing. */
async function deleteActiveStoriesByFeedListingId(
  supabaseClient,
  subscriptionId,
  listingId,
  fallbackMediaUrl,
) {
  const subId = String(subscriptionId || '').trim();
  const lid = String(listingId || '').trim();
  if (!subId || !lid) return { deleted: 0 };

  try {
    const { rows, error } = await findActiveCompanionStoriesForListing(
      supabaseClient,
      subId,
      lid,
      fallbackMediaUrl,
    );
    if (error) {
      console.error('[deleteActiveStoriesByFeedListingId] query:', error);
      return { deleted: 0, error: error.message };
    }
    const deleted = await deleteStoryRows(supabaseClient, rows);
    return { deleted };
  } catch (err) {
    console.error('[deleteActiveStoriesByFeedListingId]', err);
    return { deleted: 0, error: err?.message };
  }
}

/** Remove active (≤24h) story slides that mirror a specific media URL. */
async function deleteActiveStoriesByMediaUrl(
  supabaseClient,
  subscriptionId,
  mediaUrl,
) {
  const targetUrl = normalizeMediaUrl(mediaUrl);
  const subId = String(subscriptionId || '').trim();
  if (!targetUrl || !subId) return { deleted: 0 };

  const storyCutoff = storyActiveCutoffIso();
  try {
    const { data: storyRows, error: storyErr } = await supabaseClient
      .from('stories')
      .select('id, media_url')
      .eq('subscription_id', subId)
      .gte('created_at', storyCutoff);

    if (storyErr) {
      console.error('[deleteActiveStoriesByMediaUrl] query:', storyErr);
      return { deleted: 0, error: storyErr.message };
    }

    const matching = (storyRows || []).filter(
      (row) => normalizeMediaUrl(row.media_url) === targetUrl,
    );
    let deleted = 0;
    for (const row of matching) {
      const { error: delErr } = await supabaseClient
        .from('stories')
        .delete()
        .eq('id', row.id);
      if (!delErr) deleted += 1;
      else {
        console.error('[deleteActiveStoriesByMediaUrl] delete', row.id, delErr);
      }
    }
    return { deleted };
  } catch (err) {
    console.error('[deleteActiveStoriesByMediaUrl]', err);
    return { deleted: 0, error: err?.message };
  }
}

/** Sync homepage story slides when a feed post listing is edited. */
async function syncFeedPostStoryOnListingUpdate(
  supabaseClient,
  previousAd,
  nextAd,
) {
  if (!nextAd?.feed_post || !nextAd?.subscription_id) {
    return {
      storyUpdated: 0,
      storyRemoved: 0,
      mediaChanged: false,
      storyMatched: false,
    };
  }

  const subId = String(nextAd.subscription_id).trim();
  const listingId = String(nextAd.id || '').trim();
  const prevMedia =
    normalizeMediaUrl(previousAd?.video_url) ||
    normalizeMediaUrl(previousAd?.main_image_url);
  const nextMedia =
    normalizeMediaUrl(nextAd.video_url) ||
    normalizeMediaUrl(nextAd.main_image_url);
  if (!nextMedia) {
    return {
      storyUpdated: 0,
      storyRemoved: 0,
      mediaChanged: false,
      storyMatched: false,
    };
  }

  const mediaChanged = Boolean(prevMedia && prevMedia !== nextMedia);

  try {
    const { rows: matching, error } =
      await findActiveCompanionStoriesForListing(
        supabaseClient,
        subId,
        listingId,
        prevMedia,
      );

    if (error) {
      console.error('[syncFeedPostStoryOnListingUpdate] query:', error);
      return {
        storyUpdated: 0,
        storyRemoved: 0,
        mediaChanged,
        storyMatched: false,
      };
    }

    if (matching.length === 0) {
      return {
        storyUpdated: 0,
        storyRemoved: 0,
        mediaChanged,
        storyMatched: false,
      };
    }

    if (mediaChanged) {
      const storyRemoved = await deleteStoryRows(supabaseClient, matching);
      return {
        storyUpdated: 0,
        storyRemoved,
        mediaChanged: true,
        storyMatched: true,
      };
    }

    const nextGeneralDetails =
      nextAd.general_details && typeof nextAd.general_details === 'object'
        ? {
            ...nextAd.general_details,
            feed_listing_id: listingId || nextAd.general_details.feed_listing_id,
          }
        : listingId
          ? { feed_listing_id: listingId }
          : null;

    let storyUpdated = 0;
    for (const row of matching) {
      const updates = {};
      if (nextGeneralDetails) {
        // Merge so story-only markers (post_kind, open-house place/date) survive
        // while the post's overlay layout wins for the keys it owns.
        const existing =
          row.general_details && typeof row.general_details === 'object'
            ? row.general_details
            : {};
        updates.general_details = { ...existing, ...nextGeneralDetails };
      }
      if (Object.keys(updates).length === 0) continue;

      const { error: upErr } = await supabaseClient
        .from('stories')
        .update(updates)
        .eq('id', row.id);
      if (upErr) {
        console.error(
          '[syncFeedPostStoryOnListingUpdate] update',
          row.id,
          upErr,
        );
        continue;
      }
      storyUpdated += 1;
    }

    return {
      storyUpdated,
      storyRemoved: 0,
      mediaChanged: false,
      storyMatched: true,
    };
  } catch (err) {
    console.error('[syncFeedPostStoryOnListingUpdate]', err);
    return {
      storyUpdated: 0,
      storyRemoved: 0,
      mediaChanged,
      storyMatched: false,
    };
  }
}

/** Profile fields a user may edit from the "edit profile" screen (all account types). */
const EDITABLE_SUBSCRIPTION_FIELDS = [
  'name',
  'business_name',
  'contact_person_name',
  'broker_office_name',
  'phone',
  'mobile_phone',
  'office_phone',
  'company_website',
  'business_address',
  'company_id',
  'brokerage_license_number',
  'dealer_number',
  'activity_regions',
  'types',
  'specializations',
  'description',
  'profile_picture_url',
  'directory_cover_url',
  'directory_video_crop',
  'company_logo_url',
];

// PATCH /api/subscription/:id — update editable profile fields (all account types).
app.patch('/api/subscription/:id', async (req, res) => {
  try {
    const { id } = req.params;
    if (!id || !LISTING_AD_UUID_RE.test(String(id).trim())) {
      return res.status(400).json({ success: false, error: 'Invalid subscription id' });
    }

    const body = req.body || {};
    const wantsVideoUpdate = Object.prototype.hasOwnProperty.call(body, 'video_url');
    let existingForVideo = null;

    if (wantsVideoUpdate) {
      const { data: existing, error: fetchErr } = await supabase
        .from('subscriptions')
        .select('id, subscription_type, video_url')
        .eq('id', String(id).trim())
        .maybeSingle();

      if (fetchErr || !existing) {
        return res.status(404).json({
          success: false,
          error: 'Subscription not found',
        });
      }

      const subType = String(existing.subscription_type || '').toLowerCase();
      if (!isB2BSubscriptionType(subType)) {
        return res.status(403).json({
          success: false,
          error: 'Profile video is only available for business accounts',
        });
      }
      existingForVideo = existing;
    }

    const updates = {};
    for (const key of EDITABLE_SUBSCRIPTION_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
      let value = body[key];
      if (
        key === 'activity_regions' ||
        key === 'types' ||
        key === 'specializations'
      ) {
        if (Array.isArray(value)) {
          const items = value.map(v => String(v).trim()).filter(Boolean);
          updates[key] = items.length > 0 ? JSON.stringify(items) : null;
        } else if (typeof value === 'string') {
          const trimmed = value.trim();
          updates[key] = trimmed || null;
        } else {
          updates[key] = null;
        }
        continue;
      }
      if (key === 'directory_video_crop') {
        updates[key] = normalizeDirectoryVideoCrop(value);
        continue;
      }
      if (typeof value === 'string') {
        value = value.trim();
        if (value === '') value = null;
      }
      updates[key] = value;
    }

    for (const key of [...CHAT_OFFER_PREFERENCE_FIELDS, 'hide_private_phone']) {
      if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
      const raw = body[key];
      updates[key] =
        raw === true || raw === 'true' || raw === 1 || raw === '1';
    }

    if (wantsVideoUpdate) {
      let newVideo = body.video_url;
      if (typeof newVideo === 'string') {
        newVideo = newVideo.trim() || null;
      } else if (newVideo != null) {
        newVideo = String(newVideo).trim() || null;
      } else {
        newVideo = null;
      }
      updates.video_url = newVideo;

      const oldUrl = normalizeMediaUrl(existingForVideo.video_url);
      if (newVideo !== oldUrl) {
        updates.video_hls_url = null;
        updates.mux_asset_id = null;
        updates.mux_playback_id = null;
        updates.video_status =
          newVideo && muxVideo.isVideoUrl(newVideo) ? 'processing' : null;
      }
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ success: false, error: 'No editable fields provided' });
    }
    updates.updated_at = new Date().toISOString();

    let updateRow = updates;
    let select = SUBSCRIPTION_SELECT;
    let { data: updated, error: updateError } = await supabase
      .from('subscriptions')
      .update(updateRow)
      .eq('id', String(id).trim())
      .select(select)
      .single();
    if (updateError && isMissingBnbHostLockColumnError(updateError)) {
      select = subscriptionSelectWithoutBnbHostLock();
      ({ data: updated, error: updateError } = await supabase
        .from('subscriptions')
        .update(updateRow)
        .eq('id', String(id).trim())
        .select(select)
        .single());
    }
    if (updateError && isMissingHidePrivatePhoneColumnError(updateError)) {
      updateRow = omitHidePrivatePhone(updateRow);
      select = withoutHidePrivatePhoneColumn(select);
      ({ data: updated, error: updateError } = await supabase
        .from('subscriptions')
        .update(updateRow)
        .eq('id', String(id).trim())
        .select(select)
        .single());
    }

    if (updateError || !updated) {
      console.error('Error updating subscription profile:', updateError);
      return res.status(500).json({
        success: false,
        error: updateError?.message || 'Failed to update profile',
      });
    }

    if ('office_phone' in updates || 'phone' in updates) {
      await syncVirtualNumberForwarding(updated);
    }

    if (wantsVideoUpdate && existingForVideo) {
      const oldUrl = normalizeMediaUrl(existingForVideo.video_url);
      const newUrl = normalizeMediaUrl(updated.video_url);
      if (oldUrl && newUrl && oldUrl !== newUrl) {
        await syncActiveStoriesWithOldProfileVideo(
          supabase,
          updated.id,
          oldUrl,
          newUrl,
        );
      }
      // Only open a new 24h story when the profile video URL actually changes.
      // Do not recreate after expiry while the same video_url remains on the profile.
      if (newUrl && newUrl !== oldUrl) {
        await ensureProfileVideoStory(supabase, updated.id, newUrl);
      }
      if (!newUrl && oldUrl) {
        await removeProfileVideoStories(supabase, updated.id, oldUrl);
      }
      if (newUrl && newUrl !== oldUrl && muxVideo.isVideoUrl(newUrl)) {
        muxVideo.scheduleVideoProcessing(
          supabase,
          'subscription',
          updated.id,
          newUrl,
        );
      }
    }

    res.json({ success: true, subscription: sanitizeSubscriptionForClient(updated) });
  } catch (error) {
    console.error('Error in PATCH /api/subscription/:id:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

const SUBSCRIPTION_PHONE_COLUMNS = ['phone', 'mobile_phone', 'office_phone', 'virtual_phone'];

function digitsOnlyPhone(value) {
  return String(value || '').replace(/\D/g, '');
}

/** 0… and 972… so a local number matches an international one and the reverse. */
function phoneSearchKeys(raw) {
  const digits = digitsOnlyPhone(raw);
  if (digits.length < 7) return [];
  const keys = [digits];
  if (digits.startsWith('972') && digits.length > 3) keys.push(`0${digits.slice(3)}`);
  else if (digits.startsWith('0') && digits.length > 1) keys.push(`972${digits.slice(1)}`);
  return keys;
}

function subscriptionRowMatchesPhone(row, rawQuery) {
  const keys = phoneSearchKeys(rawQuery);
  if (keys.length === 0 || !row) return false;
  const stored = [];
  for (const col of SUBSCRIPTION_PHONE_COLUMNS) {
    const digits = digitsOnlyPhone(row[col]);
    if (!digits) continue;
    stored.push(digits);
    if (digits.startsWith('972') && digits.length > 3) stored.push(`0${digits.slice(3)}`);
    else if (digits.startsWith('0') && digits.length > 1) stored.push(`972${digits.slice(1)}`);
  }
  return keys.some((q) => stored.some((s) => s.includes(q) || (q.includes(s) && s.length >= 7)));
}

function quotedIlike(column, pattern) {
  return `${column}.ilike."${String(pattern).replace(/"/g, '')}"`;
}

/** PostgREST clauses so 0546789998 matches 054-678-9998 and +972546789998. */
function phoneIlikeClauses(rawQuery) {
  const clauses = [];
  const text = String(rawQuery || '')
    .replace(/[%*,()"\\]/g, '')
    .trim()
    .slice(0, 80);
  if (text.length >= 2) {
    const like = `%${text}%`;
    for (const col of SUBSCRIPTION_PHONE_COLUMNS) clauses.push(quotedIlike(col, like));
  }
  for (const key of phoneSearchKeys(rawQuery)) {
    const loose = `%${key.split('').join('%')}%`;
    for (const col of SUBSCRIPTION_PHONE_COLUMNS) clauses.push(quotedIlike(col, loose));
  }
  return clauses;
}

function phoneRegexpSql(paramRef) {
  return SUBSCRIPTION_PHONE_COLUMNS
    .map(
      (col) =>
        `regexp_replace(COALESCE(${col}, ''), '[^0-9]', '', 'g') LIKE ${paramRef}`,
    )
    .join(' OR ');
}

// GET /api/brokers/search?q=...&exclude_email=... — brokers only (not suspended); text match on name / contact / office / phone
app.get('/api/brokers/search', async (req, res) => {
  try {
    const rawQ = req.query.q != null ? String(req.query.q).trim() : '';
    if (rawQ.length < 2) {
      return res.json({ success: true, brokers: [] });
    }
    const safeQ = rawQ.replace(/%/g, '').replace(/,/g, '').replace(/\(/g, '').replace(/\)/g, '').replace(/\*/g, '').slice(0, 80);
    const like = `%${safeQ}%`;
    const excludeEmail = normEmail(req.query.exclude_email || '');

    const mapRowToBroker = (sub) => {
      const person = sub.name || sub.contact_person_name || '';
      const office = sub.broker_office_name || sub.business_name || '';
      const title = person.trim() || office.trim() || 'מתווך';
      let subtitle = '';
      if (office && office.trim() !== person.trim()) {
        subtitle = `תיווך ${office.trim()}`;
      } else if (office) {
        subtitle = `תיווך ${office.trim()}`;
      } else {
        subtitle = 'מתווך נדל"ן';
      }
      return {
        id: sub.id,
        email: sub.email || null,
        title,
        subtitle,
        profileImageUrl: sub.profile_picture_url || null,
      };
    };

    let list = [];

    const pool = getBrokerSearchPgPool();
    if (pool) {
      try {
        const phoneKeys = phoneSearchKeys(rawQ).map((key) => `%${key}%`);
        const phoneSql = phoneKeys
          .map((_, i) => phoneRegexpSql(`$${i + 2}`))
          .join(' OR ');
        const r = await pool.query(
          `SELECT id, email, name, contact_person_name, broker_office_name, business_name, profile_picture_url
           FROM subscriptions
           WHERE subscription_type = 'broker'
             AND status IN ('verified', 'active', 'pending_verification')
             AND (
               COALESCE(name, '') ILIKE $1
               OR COALESCE(contact_person_name, '') ILIKE $1
               OR COALESCE(broker_office_name, '') ILIKE $1
               OR COALESCE(business_name, '') ILIKE $1
               OR COALESCE(phone, '') ILIKE $1
               OR COALESCE(mobile_phone, '') ILIKE $1
               OR COALESCE(office_phone, '') ILIKE $1
               OR COALESCE(virtual_phone, '') ILIKE $1
               ${phoneSql ? `OR ${phoneSql}` : ''}
             )
           LIMIT 35`,
          [like, ...phoneKeys],
        );
        list = r.rows || [];
      } catch (pgErr) {
        console.error('GET /api/brokers/search (Postgres):', pgErr.message);
      }
    }

    if (list.length === 0) {
      const selectCols = 'id, email, name, contact_person_name, broker_office_name, business_name, profile_picture_url';
      const orFilters = [
        `name.ilike.${like}`,
        `contact_person_name.ilike.${like}`,
        `broker_office_name.ilike.${like}`,
        `business_name.ilike.${like}`,
        ...phoneIlikeClauses(rawQ),
      ].join(',');
      const { data: rows, error } = await supabase
        .from('subscriptions')
        .select(selectCols)
        .eq('subscription_type', 'broker')
        .in('status', ['verified', 'active', 'pending_verification'])
        .or(orFilters)
        .limit(35);

      if (error) {
        console.error('GET /api/brokers/search (Supabase):', error.message);
        return res.status(500).json({ success: false, error: error.message, brokers: [] });
      }
      list = rows || [];
    }

    if (excludeEmail) {
      list = list.filter((r) => normEmail(r.email) !== excludeEmail);
    }

    const brokers = list.map(mapRowToBroker);
    res.json({ success: true, brokers });
  } catch (err) {
    console.error('GET /api/brokers/search:', err);
    res.status(500).json({ success: false, error: err.message, brokers: [] });
  }
});

// GET /api/brokers/group-picker?q=&exclude_email= — brokers for multi-select; empty/short q lists first brokers (for group creation)
app.get('/api/brokers/group-picker', async (req, res) => {
  try {
    const rawQ = req.query.q != null ? String(req.query.q).trim() : '';
    const excludeEmail = normEmail(req.query.exclude_email || '');
    const limit = 60;

    const mapRowToBroker = (sub) => {
      const person = sub.name || sub.contact_person_name || '';
      const office = sub.broker_office_name || sub.business_name || '';
      const title = person.trim() || office.trim() || 'מתווך';
      let subtitle = '';
      if (office && office.trim() !== person.trim()) subtitle = `תיווך ${office.trim()}`;
      else if (office) subtitle = `תיווך ${office.trim()}`;
      else subtitle = 'מתווך נדל"ן';
      return {
        id: sub.id,
        email: sub.email || null,
        title,
        subtitle,
        profileImageUrl: sub.profile_picture_url || null,
      };
    };

    let list = [];
    const pool = getBrokerSearchPgPool();
    const useFilter = rawQ.length >= 2;
    const safeQ = rawQ.replace(/%/g, '').replace(/,/g, '').replace(/\(/g, '').replace(/\)/g, '').replace(/\*/g, '').slice(0, 80);
    const like = `%${safeQ}%`;

    if (pool) {
      try {
        if (useFilter) {
          const phoneKeys = phoneSearchKeys(rawQ).map((key) => `%${key}%`);
          const phoneSql = phoneKeys
            .map((_, i) => phoneRegexpSql(`$${i + 2}`))
            .join(' OR ');
          const r = await pool.query(
            `SELECT id, email, name, contact_person_name, broker_office_name, business_name, profile_picture_url
             FROM subscriptions
             WHERE subscription_type = 'broker'
               AND status IN ('verified', 'active', 'pending_verification')
               AND (
                 COALESCE(name, '') ILIKE $1
                 OR COALESCE(contact_person_name, '') ILIKE $1
                 OR COALESCE(broker_office_name, '') ILIKE $1
                 OR COALESCE(business_name, '') ILIKE $1
                 OR COALESCE(phone, '') ILIKE $1
                 OR COALESCE(mobile_phone, '') ILIKE $1
                 OR COALESCE(office_phone, '') ILIKE $1
                 OR COALESCE(virtual_phone, '') ILIKE $1
                 ${phoneSql ? `OR ${phoneSql}` : ''}
               )
             ORDER BY name NULLS LAST
             LIMIT ${limit}`,
            [like, ...phoneKeys],
          );
          list = r.rows || [];
        } else {
          const r = await pool.query(
            `SELECT id, email, name, contact_person_name, broker_office_name, business_name, profile_picture_url
             FROM subscriptions
             WHERE subscription_type = 'broker'
               AND status IN ('verified', 'active', 'pending_verification')
             ORDER BY name NULLS LAST
             LIMIT ${limit}`,
          );
          list = r.rows || [];
        }
      } catch (pgErr) {
        console.error('GET /api/brokers/group-picker (Postgres):', pgErr.message);
      }
    }

    if (list.length === 0) {
      const selectCols = 'id, email, name, contact_person_name, broker_office_name, business_name, profile_picture_url';
      let q = supabase
        .from('subscriptions')
        .select(selectCols)
        .eq('subscription_type', 'broker')
        .in('status', ['verified', 'active', 'pending_verification'])
        .order('name', { ascending: true })
        .limit(limit);
      if (useFilter) {
        const orFilters = [
          `name.ilike.${like}`,
          `contact_person_name.ilike.${like}`,
          `broker_office_name.ilike.${like}`,
          `business_name.ilike.${like}`,
          ...phoneIlikeClauses(rawQ),
        ].join(',');
        q = q.or(orFilters);
      }
      const { data: rows, error } = await q;
      if (error) {
        console.error('GET /api/brokers/group-picker (Supabase):', error.message);
        return res.status(500).json({ success: false, error: error.message, brokers: [] });
      }
      list = rows || [];
    }

    if (excludeEmail) list = list.filter((r) => normEmail(r.email) !== excludeEmail);
    const brokers = list.map(mapRowToBroker);
    res.json({ success: true, brokers });
  } catch (err) {
    console.error('GET /api/brokers/group-picker:', err);
    res.status(500).json({ success: false, error: err.message, brokers: [] });
  }
});

// GET /api/users/group-picker?q=&exclude_email=&audience=regular|broker_only|non_regular|all
// Used by "create group" picker:
// - regular => only regular users
// - broker_only => only brokers
// - non_regular => only broker/company/professional
app.get('/api/users/group-picker', async (req, res) => {
  try {
    const rawQ = req.query.q != null ? String(req.query.q).trim().toLowerCase() : '';
    const excludeEmail = normEmail(req.query.exclude_email || '');
    const audienceRaw = req.query.audience != null ? String(req.query.audience).trim().toLowerCase() : 'all';
    const audience =
      audienceRaw === 'regular' || audienceRaw === 'broker_only' || audienceRaw === 'non_regular'
        ? audienceRaw
        : 'all';
    const limit = 120;

    const isRegularType = (st) => !isB2BSubscriptionType(st);
    const isNonRegularType = (st) => !isRegularType(st);
    const typeLabel = (st) => {
      const t = st != null ? String(st).trim().toLowerCase() : '';
      if (t === 'broker') return 'מתווך';
      if (t === 'company') return 'חברה';
      if (t === 'business') return 'עסק';
      if (t === 'project_marketer') return 'משווק פרויקטים';
      if (t === 'professional') return 'בעל מקצוע';
      return 'לקוח';
    };

    const selectCols =
      'id, email, name, contact_person_name, subscription_type, business_name, broker_office_name, profile_picture_url, company_logo_url, status, phone, mobile_phone, office_phone, virtual_phone';
    let listQuery = supabase.from('subscriptions').select(selectCols);
    if (rawQ.length >= 1) {
      if (audience === 'broker_only') {
        listQuery = listQuery.eq('subscription_type', 'broker');
      } else if (audience === 'non_regular') {
        listQuery = listQuery.in('subscription_type', [
          'broker',
          'company',
          'business',
          'professional',
          'project_marketer',
        ]);
      } else if (audience === 'regular') {
        listQuery = listQuery.in('subscription_type', ['user', 'private', 'regular', 'customer']);
      }
      const safe = String(rawQ)
        .replace(/[%*,()"\\]/g, '')
        .trim()
        .slice(0, 80);
      const like = `%${safe}%`;
      const parts = [
        quotedIlike('name', like),
        quotedIlike('contact_person_name', like),
        quotedIlike('business_name', like),
        quotedIlike('broker_office_name', like),
        quotedIlike('email', like),
        ...phoneIlikeClauses(rawQ),
      ];
      listQuery = listQuery.or(parts.join(',')).limit(limit);
    } else {
      listQuery = listQuery.order('name', { ascending: true }).limit(limit);
    }
    const { data: rows, error } = await listQuery;

    if (error) {
      console.error('GET /api/users/group-picker:', error.message);
      return res.status(500).json({ success: false, error: error.message, users: [] });
    }

    let list = (rows || []).filter((r) => {
      const em = normEmail(r?.email);
      if (!em) return false;
      if (excludeEmail && em === excludeEmail) return false;
      // Keep active/verified-like rows; also allow null status to avoid hiding older regular users.
      const st = r?.status != null ? String(r.status).trim().toLowerCase() : '';
      if (st && st === 'suspended') return false;
      return true;
    });

    if (audience === 'regular') {
      list = list.filter((r) => isRegularType(r?.subscription_type));
    } else if (audience === 'broker_only') {
      list = list.filter((r) => String(r?.subscription_type || '').trim().toLowerCase() === 'broker');
    } else if (audience === 'non_regular') {
      list = list.filter((r) => isNonRegularType(r?.subscription_type));
    }

    if (rawQ.length >= 1) {
      list = list.filter((r) => {
        const name = r?.name != null ? String(r.name).toLowerCase() : '';
        const cp = r?.contact_person_name != null ? String(r.contact_person_name).toLowerCase() : '';
        const bn = r?.business_name != null ? String(r.business_name).toLowerCase() : '';
        const bo = r?.broker_office_name != null ? String(r.broker_office_name).toLowerCase() : '';
        const em = r?.email != null ? String(r.email).toLowerCase() : '';
        return (
          name.includes(rawQ) ||
          cp.includes(rawQ) ||
          bn.includes(rawQ) ||
          bo.includes(rawQ) ||
          em.includes(rawQ) ||
          subscriptionRowMatchesPhone(r, rawQ)
        );
      });
    }

    const users = list.map((sub) => {
      const { name, imageUrl } = getSubscriptionDisplayNameAndImage(sub);
      const email = normEmail(sub.email);
      const title = (name && String(name).trim()) || email || 'משתמש';
      return {
        id: sub.id || email,
        email,
        title,
        subtitle: audience === 'regular' ? '' : typeLabel(sub.subscription_type),
        profileImageUrl: imageUrl || null,
        subscriptionType:
          sub.subscription_type != null ? String(sub.subscription_type).trim().toLowerCase() : null,
      };
    });

    res.json({ success: true, users });
  } catch (err) {
    console.error('GET /api/users/group-picker:', err);
    res.status(500).json({ success: false, error: err.message, users: [] });
  }
});

// GET /api/chat/direct-contacts?user_email=&q= — people from 1:1 chats (for customer group picker)
app.get('/api/chat/direct-contacts', async (req, res) => {
  try {
    const userEmail = normEmail(req.query.user_email);
    const qRaw = req.query.q != null ? String(req.query.q).trim().toLowerCase() : '';
    const audienceRaw = req.query.audience != null ? String(req.query.audience).trim().toLowerCase() : 'all';
    const audience = audienceRaw === 'regular' || audienceRaw === 'non_regular' ? audienceRaw : 'all';
    if (!userEmail) return res.status(400).json({ success: false, error: 'user_email required' });

    const { data: myParts } = await supabase.from('chat_participants').select('conversation_id').eq('user_id', userEmail);
    const convIds = [...new Set((myParts || []).map((p) => p.conversation_id))];
    if (convIds.length === 0) return res.json({ success: true, contacts: [] });

    const { data: allParts } = await supabase
      .from('chat_participants')
      .select('conversation_id, user_id, display_name, profile_picture_url')
      .in('conversation_id', convIds);

    const countByConv = {};
    (allParts || []).forEach((p) => {
      countByConv[p.conversation_id] = (countByConv[p.conversation_id] || 0) + 1;
    });
    const directConvIds = new Set(convIds.filter((cid) => countByConv[cid] === 2));

    const byEmail = new Map();
    (allParts || []).forEach((p) => {
      if (!directConvIds.has(p.conversation_id)) return;
      const em = normEmail(p.user_id);
      if (!em || em === userEmail) return;
      const disp = (p.display_name && String(p.display_name).trim()) || '';
      const pic = p.profile_picture_url || null;
      const prev = byEmail.get(em);
      const title = prev ? disp || prev.title : disp || em;
      const profileImageUrl = (prev && prev.profileImageUrl) || pic;
      const subscriptionType = prev?.subscriptionType || null;
      byEmail.set(em, { email: em, title, subtitle: em, profileImageUrl, subscriptionType });
    });

    const refs = [...byEmail.keys()];
    const emailRefs = refs.filter((r) => r.includes('@'));
    const idRefs = refs.filter((r) => !r.includes('@') && CHAT_UUID_RE.test(r));
    const subsByRef = {};
    if (emailRefs.length > 0) {
      const orFilter = emailRefs.map((e) => `email.ilike.${e}`).join(',');
      const { data: subsByEmail } = await supabase
        .from('subscriptions')
        .select(
          'id, email, name, contact_person_name, subscription_type, business_name, broker_office_name, profile_picture_url, company_logo_url',
        )
        .or(orFilter);
      (subsByEmail || []).forEach((s) => {
        const e = normEmail(s.email);
        if (e) subsByRef[e] = s;
      });
    }
    if (idRefs.length > 0) {
      const { data: subsById } = await supabase
        .from('subscriptions')
        .select(
          'id, email, name, contact_person_name, subscription_type, business_name, broker_office_name, profile_picture_url, company_logo_url',
        )
        .in('id', idRefs);
      (subsById || []).forEach((s) => {
        if (s.id) subsByRef[String(s.id).toLowerCase()] = s;
      });
    }
    for (const ref of refs) {
      const sub = subsByRef[ref];
      if (!sub) continue;
      const row = byEmail.get(ref);
      if (!row) continue;
      const subName = subscriptionDisplayNameFromRow(sub);
      const subPic = subscriptionProfilePicFromRow(sub);
      const subType = sub?.subscription_type != null ? String(sub.subscription_type).trim().toLowerCase() : '';
      if (subName) row.title = subName;
      if (subPic) row.profileImageUrl = subPic;
      row.subscriptionType = subType || null;
      if ((!row.subtitle || row.subtitle === ref) && sub.email) {
        row.subtitle = String(sub.email).trim();
      }
      byEmail.set(ref, row);
    }

    let contacts = [...byEmail.values()];
    const isRegularType = (st) => {
      const t = st != null ? String(st).trim().toLowerCase() : '';
      if (!t) return true;
      return t === 'user' || t === 'private' || t === 'regular' || t === 'customer';
    };
    if (audience === 'regular') {
      contacts = contacts.filter((c) => isRegularType(c?.subscriptionType));
    } else if (audience === 'non_regular') {
      contacts = contacts.filter((c) => !isRegularType(c?.subscriptionType));
    }
    if (qRaw.length >= 1) {
      contacts = contacts.filter(
        (c) =>
          c.email.includes(qRaw) ||
          (c.title && String(c.title).toLowerCase().includes(qRaw)) ||
          (c.subtitle && String(c.subtitle).toLowerCase().includes(qRaw)),
      );
    }
    contacts.sort((a, b) => String(a.title).localeCompare(String(b.title), 'he'));
    res.json({ success: true, contacts });
  } catch (err) {
    console.error('GET /api/chat/direct-contacts:', err);
    res.status(500).json({ success: false, error: err.message, contacts: [] });
  }
});

/**
 * Load subscriptions by normalized emails. PostgREST `.or('email.ilike.x@y.com')` is unsafe — `@`
 * breaks filter parsing — so we use `.in('email', …)` with a per-email ilike fallback.
 */
async function fetchSubscriptionsByEmails(emails) {
  const unique = [...new Set((emails || []).map(normEmail).filter(Boolean))];
  if (unique.length === 0) return [];
  const { data: batch, error } = await supabase
    .from('subscriptions')
    .select('email, subscription_type')
    .in('email', unique);
  const out = [];
  const seen = new Set();
  if (!error && Array.isArray(batch)) {
    for (const row of batch) {
      if (!row?.email) continue;
      const k = normEmail(row.email);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(row);
    }
  } else if (error) {
    console.warn('[fetchSubscriptionsByEmails] .in failed, using per-email lookup:', error.message);
  }
  const missing = unique.filter((e) => !seen.has(e));
  for (const e of missing) {
    const { data: row, error: oneErr } = await supabase
      .from('subscriptions')
      .select('email, subscription_type')
      .ilike('email', e)
      .maybeSingle();
    if (oneErr || !row?.email) continue;
    const k = normEmail(row.email);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(row);
  }
  return out;
}

// POST /api/chat/groups — create group conversation + participants
app.post('/api/chat/groups', async (req, res) => {
  try {
    const creator = normEmail(req.body.creator_email);
    const rawMembers = Array.isArray(req.body.member_emails) ? req.body.member_emails : [];
    const memberEmails = [...new Set(rawMembers.map(normEmail).filter(Boolean))].filter((e) => e !== creator);
    const titleIn = req.body.title != null ? String(req.body.title).trim().slice(0, 120) : '';
    const kind = normalizeChatGroupKind(req.body.kind);

    const groupImageUrl =
      req.body.group_image_url != null && String(req.body.group_image_url).trim()
        ? String(req.body.group_image_url).trim().slice(0, 2000)
        : null;

    if (!creator) return res.status(400).json({ success: false, error: 'creator_email required' });
    if (hasOffensiveText(titleIn)) {
      return res.status(422).json({ success: false, error: CONTENT_BLOCKED_MESSAGE });
    }
    if (memberEmails.length < 1) return res.status(400).json({ success: false, error: 'At least one member required' });

    const creatorSubIdRaw =
      req.body.creator_subscription_id != null
        ? String(req.body.creator_subscription_id).trim()
        : '';

    // Rule 1: brokers — customer/broker groups; regular/professional/company/marketer — open groups.
    let creatorSub = null;
    if (creatorSubIdRaw && LISTING_AD_UUID_RE.test(creatorSubIdRaw)) {
      const byId = await supabase
        .from('subscriptions')
        .select('email, subscription_type')
        .eq('id', creatorSubIdRaw)
        .maybeSingle();
      if (byId.error) {
        return res.status(500).json({ success: false, error: byId.error.message });
      }
      creatorSub = byId.data || null;
    }
    if (!creatorSub) {
      const { data: byEmail, error: creatorErr } = await supabase
      .from('subscriptions')
      .select('email, subscription_type')
      .ilike('email', creator)
      .limit(1)
      .maybeSingle();
    if (creatorErr) {
      return res.status(500).json({ success: false, error: creatorErr.message });
    }
      creatorSub = byEmail || null;
    }
    if (
      creatorSub?.email &&
      normEmail(creatorSub.email) !== creator &&
      creatorSubIdRaw &&
      LISTING_AD_UUID_RE.test(creatorSubIdRaw)
    ) {
      return res.status(403).json({ success: false, error: 'אין הרשאה לפתוח קבוצות' });
    }
    const creatorType = String(creatorSub?.subscription_type || '')
      .trim()
      .toLowerCase();
    const creatorIsBroker = creatorType === 'broker';
    const creatorIsOpenGroup = isOpenChatGroupCreatorType(creatorType);
    if (!creatorIsBroker && !creatorIsOpenGroup) {
      return res.status(403).json({ success: false, error: 'אין הרשאה לפתוח קבוצות' });
    }
    if (!creatorIsBroker && kind === 'brokers') {
      return res.status(403).json({
        success: false,
        error: 'רק מתווכים יכולים לפתוח קבוצת מתווכים',
      });
    }
    if (creatorIsOpenGroup && kind !== 'open') {
      return res.status(403).json({
        success: false,
        error: 'ניתן לפתוח רק קבוצה פתוחה לכל סוגי המשתמשים',
      });
    }

    // Rule 2: enforce allowed member types by group kind.
    const memberTypeByEmail = new Map();
    if (memberEmails.length > 0) {
      const memberSubs = await fetchSubscriptionsByEmails(memberEmails);
      memberSubs.forEach((s) => {
        const em = normEmail(s?.email);
        if (!em) return;
        memberTypeByEmail.set(em, s?.subscription_type || null);
      });
    }
    const invalidMembers = memberEmails.filter((em) => {
      const st = memberTypeByEmail.get(em);
      return !memberAllowedForGroupKind(st, kind);
    });
    if (invalidMembers.length > 0) {
      return res.status(400).json({
        success: false,
        error: groupKindMemberError(kind),
      });
    }

    const defaultTitle =
      kind === 'brokers'
        ? 'קבוצת מתווכים'
        : creatorIsBroker
          ? 'קבוצת לקוחות'
          : 'קבוצה';
    const title = titleIn || defaultTitle;

    const insertRow = {
      type: 'group',
      title,
      group_kind: kind,
      last_message_at: new Date().toISOString(),
    };
    if (groupImageUrl) insertRow.group_image_url = groupImageUrl;

    let { data: newConv, error: convErr } = await supabase
      .from('chat_conversations')
      .insert(insertRow)
      .select('id, type, title, group_image_url, group_kind')
      .single();
    if (convErr && (isMissingGroupImageUrlColumnError(convErr) || isMissingGroupKindColumnError(convErr))) {
      console.warn(
        '[chat] chat_conversations missing optional columns — retrying group insert without them.',
      );
      const retryPayload = { type: 'group', title };
      if (groupImageUrl && !isMissingGroupImageUrlColumnError(convErr)) {
        retryPayload.group_image_url = groupImageUrl;
      }
      if (!isMissingGroupKindColumnError(convErr)) {
        retryPayload.group_kind = kind;
      }
      const retry = await supabase
        .from('chat_conversations')
        .insert(retryPayload)
        .select('id, type, title, group_image_url, group_kind')
        .single();
      newConv = retry.data;
      convErr = retry.error;
      if (convErr && isMissingGroupKindColumnError(convErr)) {
        const retry2 = await supabase
          .from('chat_conversations')
          .insert({ type: 'group', title, ...(groupImageUrl ? { group_image_url: groupImageUrl } : {}) })
        .select('id, type, title')
          .single();
        newConv = retry2.data;
        convErr = retry2.error;
      }
    } else if (convErr && isMissingGroupKindColumnError(convErr)) {
      const retry = await supabase
        .from('chat_conversations')
        .insert({ type: 'group', title, ...(groupImageUrl ? { group_image_url: groupImageUrl } : {}) })
        .select('id, type, title, group_image_url')
        .single();
      newConv = retry.data;
      convErr = retry.error;
    }
    if (convErr || !newConv?.id) {
      console.error('POST /api/chat/groups conv:', convErr?.message);
      return res.status(500).json({ success: false, error: convErr?.message || 'Failed to create conversation' });
    }
    const convId = newConv.id;

    const uniqueMembers = [
      ...new Set(memberEmails.filter((e) => e && e !== creator)),
    ];
    const rows = [
      { conversation_id: convId, user_id: creator },
      ...uniqueMembers.map((e) => ({ conversation_id: convId, user_id: e })),
    ];
    const { error: partErr } = await supabase.from('chat_participants').insert(rows);
    if (partErr) {
      await supabase.from('chat_conversations').delete().eq('id', convId);
      return res.status(500).json({ success: false, error: partErr.message });
    }

    const setCreator = await supabase
      .from('chat_conversations')
      .update({ group_creator_email: creator })
      .eq('id', convId);
    if (setCreator.error && !isMissingGroupCreatorEmailColumnError(setCreator.error)) {
      console.warn('POST /api/chat/groups set group_creator_email:', setCreator.error.message);
    }
    const markOwner = await supabase
      .from('chat_participants')
      .update({ group_role: 'owner' })
      .eq('conversation_id', convId)
      .eq('user_id', creator);
    if (markOwner.error && !isMissingGroupRoleColumnError(markOwner.error)) {
      console.warn('POST /api/chat/groups set creator group_role:', markOwner.error.message);
    }

    // Fallback persistence path when chat_conversations.group_image_url is unavailable:
    // store group avatar URL on participants rows for this conversation only.
    if (groupImageUrl && (!newConv?.group_image_url || isMissingGroupImageUrlColumnError(convErr))) {
      const { error: participantPicErr } = await supabase
        .from('chat_participants')
        .update({ profile_picture_url: groupImageUrl })
        .eq('conversation_id', convId);
      if (participantPicErr) {
        console.warn('POST /api/chat/groups participant group image fallback failed:', participantPicErr.message);
      }
    }

    res.json({
      success: true,
      conversation: {
        id: convId,
        type: 'group',
        title,
        isGroup: true,
        otherUserEmail: null,
        name: title,
        profileImageUrl: newConv?.group_image_url || groupImageUrl || null,
      },
    });
  } catch (err) {
    console.error('POST /api/chat/groups:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/chat/groups/add-members — body: user_email, conversation_id, member_emails[]
app.post('/api/chat/groups/add-members', async (req, res) => {
  try {
    const actorEmail = normEmail(req.body.user_email);
    const convId = req.body.conversation_id != null ? String(req.body.conversation_id).trim() : '';
    const rawMembers = Array.isArray(req.body.member_emails) ? req.body.member_emails : [];
    const memberEmails = [...new Set(rawMembers.map(normEmail).filter(Boolean))];

    if (!actorEmail || !convId) {
      return res.status(400).json({ success: false, error: 'user_email and conversation_id required' });
    }
    if (memberEmails.length < 1) {
      return res.status(400).json({ success: false, error: 'At least one member required' });
    }

    let convSelect = await supabase
      .from('chat_conversations')
      .select('id, type, title, group_kind, group_creator_email')
      .eq('id', convId)
      .maybeSingle();
    if (convSelect.error && isMissingGroupKindColumnError(convSelect.error)) {
      convSelect = await supabase
        .from('chat_conversations')
        .select('id, type, title, group_creator_email')
        .eq('id', convId)
        .maybeSingle();
    } else if (convSelect.error && isMissingGroupCreatorEmailColumnError(convSelect.error)) {
      convSelect = await supabase
        .from('chat_conversations')
        .select('id, type, title, group_kind')
        .eq('id', convId)
        .maybeSingle();
    }
    const conv = convSelect.data;
    if (convSelect.error || !conv || String(conv.type || '').trim().toLowerCase() !== 'group') {
      return res.status(400).json({ success: false, error: 'Not a group conversation' });
    }

    const { data: actorSub, error: actorErr } = await supabase
      .from('subscriptions')
      .select('email, subscription_type')
      .ilike('email', actorEmail)
      .limit(1)
      .maybeSingle();
    if (actorErr) return res.status(500).json({ success: false, error: actorErr.message });
    const actorType = String(actorSub?.subscription_type || '').trim().toLowerCase();
    const actorIsBroker = isBrokerSubscriptionTypeForGroup(actorType);
    const actorIsOpenGroup = isOpenChatGroupCreatorType(actorType);
    if (!actorIsBroker && !actorIsOpenGroup) {
      return res.status(403).json({ success: false, error: 'אין הרשאה להוסיף חברים לקבוצה' });
    }

    const { data: parts, error: partsErr } = await supabase
      .from('chat_participants')
      .select('user_id')
      .eq('conversation_id', convId);
    if (partsErr) return res.status(500).json({ success: false, error: partsErr.message });
    const existingMembers = [...new Set((parts || []).map((p) => normEmail(p.user_id)).filter(Boolean))];
    if (!existingMembers.includes(actorEmail)) {
      return res.status(403).json({ success: false, error: 'Not a participant' });
    }

    const currentEmails = [...new Set(existingMembers)];
    const currentSubs = await fetchSubscriptionsByEmails(currentEmails);
    const currentTypeByEmail = {};
    (currentSubs || []).forEach((s) => {
      const e = normEmail(s?.email);
      if (e) currentTypeByEmail[e] = String(s?.subscription_type || '').trim().toLowerCase();
    });
    const creatorEmailNorm =
      conv.group_creator_email != null ? normEmail(conv.group_creator_email) : '';
    let groupKind = conv.group_kind != null ? normalizeChatGroupKind(conv.group_kind) : null;
    if (!groupKind) {
      groupKind = inferLegacyChatGroupKind(currentTypeByEmail, creatorEmailNorm);
    }

    // Non-brokers may not add members to broker-only groups.
    if (!actorIsBroker && groupKind === 'brokers') {
      return res.status(403).json({
        success: false,
        error: 'ניתן להוסיף חברים רק לקבוצה רגילה או קבוצה פתוחה',
      });
    }

    const targetMembers = memberEmails.filter((e) => !existingMembers.includes(e));
    if (targetMembers.length === 0) {
      return res.json({ success: true, added: 0 });
    }

    const addSubs = await fetchSubscriptionsByEmails(targetMembers);
    const addTypeByEmail = new Map();
    (addSubs || []).forEach((s) => {
      const e = normEmail(s?.email);
      if (e) addTypeByEmail.set(e, String(s?.subscription_type || '').trim().toLowerCase());
    });

    const invalid = targetMembers.filter((e) => {
      const st = addTypeByEmail.get(e);
      return !memberAllowedForGroupKind(st, groupKind);
    });
    if (invalid.length > 0) {
      return res.status(400).json({
        success: false,
        error: groupKindMemberError(groupKind),
      });
    }

    const rows = targetMembers.map((e) => ({ conversation_id: convId, user_id: e }));
    const { error: addErr } = await supabase.from('chat_participants').insert(rows);
    if (addErr) return res.status(500).json({ success: false, error: addErr.message });

    res.json({ success: true, added: targetMembers.length });
  } catch (err) {
    console.error('POST /api/chat/groups/add-members:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// PATCH /api/chat/group-description — body: user_email, conversation_id, group_description
app.patch('/api/chat/group-description', async (req, res) => {
  try {
    const userEmail = normEmail(req.body.user_email);
    const convId = req.body.conversation_id != null ? String(req.body.conversation_id).trim() : '';
    const descIn = req.body.group_description != null ? String(req.body.group_description) : '';
    const groupDescription = descIn.trim().slice(0, 2000);

    if (!userEmail || !convId) {
      return res.status(400).json({ success: false, error: 'user_email and conversation_id required' });
    }

    const { data: parts } = await supabase.from('chat_participants').select('user_id').eq('conversation_id', convId);
    const members = (parts || []).map((p) => normEmail(p.user_id));
    if (!members.includes(userEmail)) {
      return res.status(403).json({ success: false, error: 'Not a participant' });
    }

    const { data: conv } = await supabase.from('chat_conversations').select('type').eq('id', convId).maybeSingle();
    if (!conv || conv.type !== 'group') {
      return res.status(400).json({ success: false, error: 'Not a group conversation' });
    }

    const { error: upErr } = await supabase
      .from('chat_conversations')
      .update({ group_description: groupDescription })
      .eq('id', convId);

    if (upErr && isMissingGroupDescriptionColumnError(upErr)) {
      return res.status(500).json({
        success: false,
        error: 'Database column group_description missing — run migration-chat-group-description.sql',
      });
    }
    if (upErr) {
      console.error('PATCH /api/chat/group-description:', upErr);
      return res.status(500).json({ success: false, error: upErr.message });
    }

    res.json({ success: true, group_description: groupDescription });
  } catch (err) {
    console.error('PATCH /api/chat/group-description:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// PATCH /api/chat/group-title — body: user_email, conversation_id, title
app.patch('/api/chat/group-title', async (req, res) => {
  try {
    const actorEmail = normEmail(req.body.user_email);
    const convId = req.body.conversation_id != null ? String(req.body.conversation_id).trim() : '';
    const titleIn = req.body.title != null ? String(req.body.title).trim().slice(0, 120) : '';

    if (!actorEmail || !convId) {
      return res.status(400).json({ success: false, error: 'user_email and conversation_id required' });
    }
    if (!titleIn) return res.status(400).json({ success: false, error: 'title required' });
    if (hasOffensiveText(titleIn)) {
      return res.status(422).json({ success: false, error: CONTENT_BLOCKED_MESSAGE });
    }

    const { data: actorSub } = await supabase
      .from('subscriptions')
      .select('subscription_type')
      .ilike('email', actorEmail)
      .maybeSingle();
    const actorBroker = String(actorSub?.subscription_type || '').trim().toLowerCase() === 'broker';
    if (!actorBroker) return res.status(403).json({ success: false, error: 'רק מתווכים יכולים לערוך את שם הקבוצה' });

    let partsSel = await supabase
      .from('chat_participants')
      .select('user_id, group_role')
      .eq('conversation_id', convId);
    if (partsSel.error && isMissingGroupRoleColumnError(partsSel.error)) {
      partsSel = await supabase.from('chat_participants').select('user_id').eq('conversation_id', convId);
    }
    if (partsSel.error) return res.status(500).json({ success: false, error: partsSel.error.message });

    const partsRows = partsSel.data || [];
    const actorRow = partsRows.find((p) => normEmail(p.user_id) === actorEmail);
    if (!actorRow) return res.status(403).json({ success: false, error: 'Not a participant' });

    let convMeta = await supabase
      .from('chat_conversations')
      .select('type, group_creator_email')
      .eq('id', convId)
      .maybeSingle();
    if (convMeta.error && isMissingGroupCreatorEmailColumnError(convMeta.error)) {
      convMeta = await supabase.from('chat_conversations').select('type').eq('id', convId).maybeSingle();
    }
    const conv = convMeta.data;
    if (!conv || String(conv.type || '').trim().toLowerCase() !== 'group') {
      return res.status(400).json({ success: false, error: 'Not a group conversation' });
    }

    const creatorEm = conv.group_creator_email != null ? normEmail(conv.group_creator_email) : '';
    const ar = resolvedGroupRole({ user_id: actorRow.user_id, group_role: actorRow.group_role }, creatorEm);
    if (ar !== 'owner' && ar !== 'manager') {
      return res.status(403).json({ success: false, error: 'רק יוצר או מנהל יכולים לערוך את שם הקבוצה' });
    }

    const { error: upErr } = await supabase.from('chat_conversations').update({ title: titleIn }).eq('id', convId);
    if (upErr) {
      console.error('PATCH /api/chat/group-title:', upErr);
      return res.status(500).json({ success: false, error: upErr.message });
    }
    res.json({ success: true, title: titleIn });
  } catch (err) {
    console.error('PATCH /api/chat/group-title:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/chat/groups/remove-member — body: user_email, conversation_id, member_email
app.post('/api/chat/groups/remove-member', async (req, res) => {
  try {
    const actorEmail = normEmail(req.body.user_email);
    const convId = req.body.conversation_id != null ? String(req.body.conversation_id).trim() : '';
    const targetEmail = normEmail(req.body.member_email);

    if (!actorEmail || !convId || !targetEmail) {
      return res.status(400).json({ success: false, error: 'user_email, conversation_id, and member_email required' });
    }

    const { data: convRow } = await supabase.from('chat_conversations').select('id, type').eq('id', convId).maybeSingle();
    if (!convRow || String(convRow.type || '').trim().toLowerCase() !== 'group') {
      return res.status(400).json({ success: false, error: 'Not a group conversation' });
    }

    let convFull = await supabase
      .from('chat_conversations')
      .select('group_creator_email')
      .eq('id', convId)
      .maybeSingle();
    if (convFull.error && isMissingGroupCreatorEmailColumnError(convFull.error)) {
      convFull = { data: {} };
    }
    const creatorEmailStored =
      convFull.data?.group_creator_email != null ? normEmail(convFull.data.group_creator_email) : '';

    let pSel = await supabase
      .from('chat_participants')
      .select('user_id, group_role, joined_at')
      .eq('conversation_id', convId);
    if (pSel.error && isMissingGroupRoleColumnError(pSel.error)) {
      pSel = await supabase.from('chat_participants').select('user_id, joined_at').eq('conversation_id', convId);
    }
    if (pSel.error) return res.status(500).json({ success: false, error: pSel.error.message });

    const allParts = pSel.data || [];
    const actorPart = allParts.find((p) => normEmail(p.user_id) === actorEmail);
    const targetPart = allParts.find((p) => normEmail(p.user_id) === targetEmail);
    if (!actorPart) return res.status(403).json({ success: false, error: 'Not a participant' });
    if (!targetPart) return res.status(400).json({ success: false, error: 'Member not in group' });

    const actorRole = resolvedGroupRole(actorPart, creatorEmailStored);
    const targetRole = resolvedGroupRole(targetPart, creatorEmailStored);

    const isSelf = actorEmail === targetEmail;
    if (!isSelf) {
      if (targetRole === 'owner') {
        return res.status(403).json({ success: false, error: 'לא ניתן להסיר את יוצר הקבוצה' });
      }
      if (actorRole !== 'owner' && actorRole !== 'manager') {
        return res.status(403).json({ success: false, error: 'רק יוצר או מנהל יכולים להסיר חברים' });
      }
    }

    const { error: delErr } = await supabase
      .from('chat_participants')
      .delete()
      .eq('conversation_id', convId)
      .eq('user_id', targetPart.user_id);

    if (delErr) return res.status(500).json({ success: false, error: delErr.message });

    const { count: remainingCount } = await supabase
      .from('chat_participants')
      .select('*', { count: 'exact', head: true })
      .eq('conversation_id', convId);

    if (!remainingCount || remainingCount === 0) {
      await supabase.from('chat_conversations').delete().eq('id', convId);
      return res.json({ success: true, removed: true, conversationDeleted: true });
    }

    if (targetRole === 'owner' || (creatorEmailStored && targetEmail === creatorEmailStored)) {
      let rest = await supabase
        .from('chat_participants')
        .select('user_id, joined_at, group_role')
        .eq('conversation_id', convId)
        .order('joined_at', { ascending: true, nullsFirst: true });
      if (rest.error && isMissingGroupRoleColumnError(rest.error)) {
        rest = await supabase
          .from('chat_participants')
          .select('user_id, joined_at')
          .eq('conversation_id', convId)
          .order('joined_at', { ascending: true, nullsFirst: true });
      }
      const restRows = rest.data || [];
      const successor = restRows[0];
      if (successor) {
        const succEmail = normEmail(successor.user_id);
        const upRole = await supabase
          .from('chat_participants')
          .update({ group_role: 'owner' })
          .eq('conversation_id', convId)
          .eq('user_id', successor.user_id);
        if (upRole.error && !isMissingGroupRoleColumnError(upRole.error)) {
          console.warn('succession group_role update:', upRole.error.message);
        }
        const upCr = await supabase
          .from('chat_conversations')
          .update({ group_creator_email: succEmail })
          .eq('id', convId);
        if (upCr.error && !isMissingGroupCreatorEmailColumnError(upCr.error)) {
          console.warn('succession group_creator_email update:', upCr.error.message);
        }
      }
    }

    res.json({ success: true, removed: true, conversationDeleted: false });
  } catch (err) {
    console.error('POST /api/chat/groups/remove-member:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/chat/groups/delete — owner only. Removes every member, including the deleter, then drops the group.
app.post('/api/chat/groups/delete', async (req, res) => {
  try {
    const actorEmail = normEmail(req.body.user_email);
    const convId = req.body.conversation_id != null ? String(req.body.conversation_id).trim() : '';
    if (!actorEmail || !convId) {
      return res.status(400).json({ success: false, error: 'user_email and conversation_id required' });
    }

    const { data: convRow } = await supabase.from('chat_conversations').select('id, type').eq('id', convId).maybeSingle();
    if (!convRow || String(convRow.type || '').trim().toLowerCase() !== 'group') {
      return res.status(400).json({ success: false, error: 'Not a group conversation' });
    }

    let convFull = await supabase
      .from('chat_conversations')
      .select('group_creator_email')
      .eq('id', convId)
      .maybeSingle();
    if (convFull.error && isMissingGroupCreatorEmailColumnError(convFull.error)) {
      convFull = { data: {} };
    }
    const creatorEmailStored =
      convFull.data?.group_creator_email != null ? normEmail(convFull.data.group_creator_email) : '';

    let pSel = await supabase
      .from('chat_participants')
      .select('user_id, group_role')
      .eq('conversation_id', convId);
    if (pSel.error && isMissingGroupRoleColumnError(pSel.error)) {
      pSel = await supabase.from('chat_participants').select('user_id').eq('conversation_id', convId);
    }
    if (pSel.error) return res.status(500).json({ success: false, error: pSel.error.message });

    const actorPart = (pSel.data || []).find((p) => normEmail(p.user_id) === actorEmail);
    if (!actorPart) return res.status(403).json({ success: false, error: 'Not a participant' });
    if (resolvedGroupRole(actorPart, creatorEmailStored) !== 'owner') {
      return res.status(403).json({ success: false, error: 'רק יוצר הקבוצה יכול למחוק אותה' });
    }

    const { error: partsErr } = await supabase.from('chat_participants').delete().eq('conversation_id', convId);
    if (partsErr) return res.status(500).json({ success: false, error: partsErr.message });

    const { error: convErr } = await supabase.from('chat_conversations').delete().eq('id', convId);
    if (convErr) {
      console.error('POST /api/chat/groups/delete conversation:', convErr.message);
    }

    res.json({ success: true, conversationDeleted: true, removedSelf: true });
  } catch (err) {
    console.error('POST /api/chat/groups/delete:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/chat/groups/member-role — body: user_email, conversation_id, target_email, role: manager | member
app.post('/api/chat/groups/member-role', async (req, res) => {
  try {
    const actorEmail = normEmail(req.body.user_email);
    const convId = req.body.conversation_id != null ? String(req.body.conversation_id).trim() : '';
    const targetEmail = normEmail(req.body.target_email);
    const roleRaw = req.body.role != null ? String(req.body.role).trim().toLowerCase() : '';
    const nextRole = roleRaw === 'manager' || roleRaw === 'member' ? roleRaw : null;

    if (!actorEmail || !convId || !targetEmail || !nextRole) {
      return res.status(400).json({
        success: false,
        error: 'user_email, conversation_id, target_email, and role (manager|member) required',
      });
    }

    let convFull = await supabase
      .from('chat_conversations')
      .select('type, group_creator_email')
      .eq('id', convId)
      .maybeSingle();
    if (convFull.error && isMissingGroupCreatorEmailColumnError(convFull.error)) {
      convFull = await supabase.from('chat_conversations').select('type').eq('id', convId).maybeSingle();
    }
    const conv = convFull.data;
    if (!conv || String(conv.type || '').trim().toLowerCase() !== 'group') {
      return res.status(400).json({ success: false, error: 'Not a group conversation' });
    }
    const creatorEmailStored =
      conv.group_creator_email != null ? normEmail(conv.group_creator_email) : '';

    let pSel = await supabase
      .from('chat_participants')
      .select('user_id, group_role')
      .eq('conversation_id', convId);
    if (pSel.error && isMissingGroupRoleColumnError(pSel.error)) {
      return res.status(500).json({
        success: false,
        error: 'Database column group_role missing — run migration-chat-group-management.sql',
      });
    }
    if (pSel.error) return res.status(500).json({ success: false, error: pSel.error.message });

    const rows = pSel.data || [];
    const actorPart = rows.find((p) => normEmail(p.user_id) === actorEmail);
    const targetPart = rows.find((p) => normEmail(p.user_id) === targetEmail);
    if (!actorPart || !targetPart) return res.status(403).json({ success: false, error: 'Not a participant' });

    const actorRole = resolvedGroupRole(actorPart, creatorEmailStored);
    if (actorRole !== 'owner') {
      return res.status(403).json({ success: false, error: 'רק יוצר הקבוצה יכול לנהל תפקידי מנהל' });
    }

    const targetRole = resolvedGroupRole(targetPart, creatorEmailStored);
    if (targetRole === 'owner') {
      return res.status(400).json({ success: false, error: 'לא ניתן לשנות את תפקיד יוצר הקבוצה' });
    }

    const { error: upErr } = await supabase
      .from('chat_participants')
      .update({ group_role: nextRole })
      .eq('conversation_id', convId)
      .eq('user_id', targetPart.user_id);

    if (upErr) {
      console.error('POST /api/chat/groups/member-role:', upErr);
      return res.status(500).json({ success: false, error: upErr.message });
    }

    res.json({ success: true, group_role: nextRole });
  } catch (err) {
    console.error('POST /api/chat/groups/member-role:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/chat/group-messages?user_email=&conversation_id=
app.get('/api/chat/group-messages', async (req, res) => {
  try {
    const userEmail = normEmail(req.query.user_email);
    const convId = req.query.conversation_id != null ? String(req.query.conversation_id).trim() : '';
    if (!userEmail || !convId) return res.status(400).json({ success: false, error: 'user_email and conversation_id required' });

    let partsRes = await supabase
      .from('chat_participants')
      .select('user_id, display_name, profile_picture_url, group_role')
      .eq('conversation_id', convId);
    if (partsRes.error && isMissingGroupRoleColumnError(partsRes.error)) {
      partsRes = await supabase
        .from('chat_participants')
        .select('user_id, display_name, profile_picture_url')
        .eq('conversation_id', convId);
    }
    if (partsRes.error) return res.status(500).json({ success: false, error: partsRes.error.message });
    const parts = partsRes.data;

    const members = (parts || []).map((p) => normEmail(p.user_id)).filter(Boolean);
    if (!members.includes(userEmail)) return res.status(403).json({ success: false, error: 'Not a participant' });

    const selfRefs = await chatSelfRefsForEmail(userEmail);
    markChatConversationRead(userEmail, convId, selfRefs);
    const peerLastReadAt = await loadPeerLastReadAt(convId, selfRefs);

    let list;
    try {
      list = await loadChatMessagesForConversation(convId, userEmail, { peerLastReadAt });
    } catch (loadErr) {
      return res.status(500).json({ success: false, error: loadErr?.message || 'Unable to load group messages' });
    }

    const blockedRefs = await accountSafety.blockedRefsFor(userEmail);
    if (blockedRefs.size) {
      list = list.filter(m => !blockedRefs.has(String(m.senderId || '').trim().toLowerCase()));
    }

    let group = { title: 'קבוצה', profileImageUrl: null, description: null, groupKind: null };
    let convMeta = null;
    const [rAll, rCreator] = await Promise.all([
      supabase
      .from('chat_conversations')
        .select('title, group_image_url, group_description, group_kind')
      .eq('id', convId)
        .maybeSingle(),
      supabase
        .from('chat_conversations')
        .select('group_creator_email')
        .eq('id', convId)
        .maybeSingle(),
    ]);
    if (!rAll.error && rAll.data) {
      convMeta = rAll.data;
    } else if (rAll.error && isMissingGroupKindColumnError(rAll.error)) {
      const rKindFb = await supabase
        .from('chat_conversations')
        .select('title, group_image_url, group_description')
        .eq('id', convId)
        .maybeSingle();
      convMeta = rKindFb.error ? null : rKindFb.data;
    } else if (rAll.error && isMissingGroupDescriptionColumnError(rAll.error)) {
      const r2 = await supabase.from('chat_conversations').select('title, group_image_url').eq('id', convId).maybeSingle();
      if (!r2.error && r2.data) convMeta = { ...r2.data, group_description: null };
      else if (r2.error && isMissingGroupImageUrlColumnError(r2.error)) {
        const r3 = await supabase.from('chat_conversations').select('title').eq('id', convId).maybeSingle();
        convMeta = r3.data ? { ...r3.data, group_image_url: null, group_description: null } : null;
      }
    } else if (rAll.error && isMissingGroupImageUrlColumnError(rAll.error)) {
      const r2 = await supabase.from('chat_conversations').select('title, group_description').eq('id', convId).maybeSingle();
      if (!r2.error && r2.data) convMeta = { ...r2.data, group_image_url: null };
      else if (r2.error && isMissingGroupDescriptionColumnError(r2.error)) {
        const r3 = await supabase.from('chat_conversations').select('title').eq('id', convId).maybeSingle();
        convMeta = r3.data ? { ...r3.data, group_image_url: null, group_description: null } : null;
      }
    }
    let creatorEmailForRoles = '';
    if (!rCreator.error && rCreator.data?.group_creator_email) {
      creatorEmailForRoles = normEmail(rCreator.data.group_creator_email);
    }

    if (convMeta) {
      const t = convMeta.title != null ? String(convMeta.title).trim() : '';
      const pic =
        convMeta.group_image_url != null && String(convMeta.group_image_url).trim()
          ? String(convMeta.group_image_url).trim()
          : null;
      const desc =
        convMeta.group_description != null && String(convMeta.group_description).trim()
          ? String(convMeta.group_description).trim()
          : null;
      group = {
        title: t || 'קבוצה',
        profileImageUrl: pic,
        description: desc,
        creatorEmail: creatorEmailForRoles || null,
        groupKind:
          convMeta.group_kind != null
            ? normalizeChatGroupKind(convMeta.group_kind)
            : null,
      };
    } else if (creatorEmailForRoles) {
      group = { ...group, creatorEmail: creatorEmailForRoles };
    }

    const memberList = [];
    const seenMemberKeys = new Set();
    for (const p of parts || []) {
      const em = normEmail(p.user_id);
      if (!em) continue;
      if (seenMemberKeys.has(em)) continue;
      seenMemberKeys.add(em);
      memberList.push({
        userRef: p.user_id != null ? String(p.user_id).trim() : null,
        email: em,
        groupRole: resolvedGroupRole(p, creatorEmailForRoles),
        name: p.display_name != null && String(p.display_name).trim() ? String(p.display_name).trim() : null,
        participantProfileImageUrl:
          p.profile_picture_url != null && String(p.profile_picture_url).trim()
            ? String(p.profile_picture_url).trim()
            : null,
        profileImageUrl: null,
        subscriptionType: null,
      });
    }
    const memberEmails = [
      ...new Set(memberList.map((m) => m.email).filter((em) => em.includes('@'))),
    ];
    const memberIds = [
      ...new Set(
        memberList
          .map((m) => (m.userRef ? String(m.userRef).trim().toLowerCase() : ''))
          .filter((id) => id && CHAT_UUID_RE.test(id)),
      ),
    ];
    const subsByRef = new Map();
    const subSelect =
      'id, email, name, contact_person_name, subscription_type, business_name, broker_office_name, profile_picture_url, company_logo_url';
    const subLookups = [];
    if (memberEmails.length > 0) {
      subLookups.push(
        supabase.from('subscriptions').select(subSelect).in('email', memberEmails),
      );
    }
    if (memberIds.length > 0) {
      subLookups.push(
        supabase.from('subscriptions').select(subSelect).in('id', memberIds),
      );
    }
    if (subLookups.length > 0) {
      const subResults = await Promise.all(subLookups);
      for (const subsRes of subResults) {
        for (const sub of subsRes.data || []) {
          const emailKey = normEmail(sub.email);
          if (emailKey) subsByRef.set(emailKey, sub);
          if (sub.id != null) subsByRef.set(String(sub.id).trim().toLowerCase(), sub);
        }
      }
    }
    for (const m of memberList) {
      const sub =
        subsByRef.get(m.email) ||
        (m.userRef ? subsByRef.get(String(m.userRef).trim().toLowerCase()) : null);
        if (sub) {
        const subEmail = normEmail(sub.email);
        if (subEmail) m.email = subEmail;
        m.subscriptionId = sub.id != null ? String(sub.id).trim() : null;
          if (!m.name) m.name = subscriptionDisplayNameFromRow(sub);
          m.subscriptionType =
            sub?.subscription_type != null ? String(sub.subscription_type).trim().toLowerCase() : null;
        m.profileImageUrl = asPublicImageUrl(subscriptionProfilePicFromRow(sub));
        }
        if (!m.profileImageUrl && m.participantProfileImageUrl) {
        m.profileImageUrl = asPublicImageUrl(m.participantProfileImageUrl);
      }
      if (!m.name) m.name = m.email.includes('@') ? m.email.split('@')[0] : m.email || m.email;
    }
    const uniqueMembers = [];
    const seenCanonical = new Set();
    for (const m of memberList) {
      const canon =
        (m.subscriptionId && String(m.subscriptionId).trim().toLowerCase()) ||
        (m.email && m.email.includes('@') ? m.email : '') ||
        (m.userRef ? String(m.userRef).trim().toLowerCase() : '');
      if (!canon || seenCanonical.has(canon)) continue;
      seenCanonical.add(canon);
      if (m.email && m.email.includes('@')) seenCanonical.add(m.email);
      uniqueMembers.push(m);
    }
    uniqueMembers.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'he'));

    res.json({ success: true, messages: list, conversation_id: convId, group, members: uniqueMembers, peerLastReadAt });
  } catch (err) {
    console.error('GET /api/chat/group-messages:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/chat/group-messages — body: conversation_id, sender_email, body, optional media
app.post('/api/chat/group-messages', async (req, res) => {
  try {
    const senderEmail = normEmail(req.body.sender_email);
    const convId = req.body.conversation_id != null ? String(req.body.conversation_id).trim() : '';
    const bodyRaw = req.body.body != null ? String(req.body.body).trim() : '';
    const mediaTypeRaw = req.body.media_type != null ? String(req.body.media_type).trim().toLowerCase() : '';
    const mediaUrlRaw = req.body.media_url != null ? String(req.body.media_url).trim() : '';
    const mediaType = normalizeChatMediaType(mediaTypeRaw);
    const mediaUrl = mediaUrlRaw;
    const listingIdRaw = req.body.listing_id != null ? String(req.body.listing_id).trim() : '';
    const listingIdForMessage =
      listingIdRaw && CHAT_LISTING_ID_UUID_RE.test(listingIdRaw) ? listingIdRaw : null;
    const listingShareToStore =
      req.body.listing_share === true ||
      req.body.listing_share === 'true' ||
      req.body.listing_share === 1 ||
      req.body.listing_share === '1';

    if (!senderEmail || !convId) return res.status(400).json({ success: false, error: 'sender_email and conversation_id required' });
    if (!bodyRaw && !mediaUrl) return res.status(400).json({ success: false, error: 'body or media_url required' });
    if (mediaUrl && !mediaType) return res.status(400).json({ success: false, error: 'media_type required with media_url' });

    const { data: parts } = await supabase.from('chat_participants').select('user_id').eq('conversation_id', convId);
    const members = (parts || []).map((p) => normEmail(p.user_id));
    if (!members.includes(senderEmail)) return res.status(403).json({ success: false, error: 'Not a participant' });
    const pushMembers = await accountSafety.withoutBlockersOf(senderEmail, members);

    let listingToStore = null;
    if (listingIdForMessage) {
      if (listingShareToStore) {
        listingToStore = listingIdForMessage;
      } else {
        const { data: adRow } = await supabase
          .from('ads')
          .select('id')
          .eq('id', listingIdForMessage)
          .maybeSingle();
        if (adRow?.id) listingToStore = listingIdForMessage;
      }
    }

    const insertPayload = {
      conversation_id: convId,
      sender_id: senderEmail,
      receiver_id: null,
      body: bodyRaw || '',
    };
    if (mediaType && mediaUrl) {
      insertPayload.media_type = mediaType;
      insertPayload.media_url = mediaUrl;
    }
    if (listingToStore) {
      insertPayload.listing_id = listingToStore;
    }
    if (listingShareToStore) {
      insertPayload.is_listing_share = true;
    }

    const { data: msg, error } = await supabase
      .from('chat_messages')
      .insert(insertPayload)
      .select('id, sender_id, body, created_at, media_type, media_url, listing_id, is_listing_share')
      .single();
    if (error) {
      const fallbackRow = { conversation_id: convId, sender_id: senderEmail, receiver_id: null, body: bodyRaw || '' };
      if (listingToStore) fallbackRow.listing_id = listingToStore;
      if (listingShareToStore) fallbackRow.is_listing_share = true;
      if (mediaType && mediaUrl) {
        fallbackRow.media_type = mediaType;
        fallbackRow.media_url = mediaUrl;
      }
      const fallback = await supabase
        .from('chat_messages')
        .insert(fallbackRow)
        .select('id, sender_id, body, created_at, media_type, media_url, listing_id, is_listing_share')
        .single();
      if (fallback.error) return res.status(500).json({ success: false, error: fallback.error.message });
      await supabase.from('chat_conversations').update({ last_message_at: fallback.data.created_at }).eq('id', convId);
      await chatPush.notifyChatMessage(supabase, {
        conversationId: convId,
        senderEmail,
        recipientEmails: pushMembers,
        body: bodyRaw,
        mediaType: mediaUrl ? mediaType : null,
        listingShare: listingShareToStore,
        isGroup: true,
      });
      const fd = fallback.data;
      return res.json({
        success: true,
        message: {
          id: fd.id,
          senderId: fd.sender_id,
          body: fd.body,
          mediaType: fd.media_type || null,
          mediaUrl: fd.media_url || null,
          listingId: fd.listing_id != null ? String(fd.listing_id) : null,
          listingShare: fd.is_listing_share === true,
          createdAt: fd.created_at,
          isMe: true,
        },
      });
    }
    await supabase.from('chat_conversations').update({ last_message_at: msg.created_at }).eq('id', convId);
    await chatPush.notifyChatMessage(supabase, {
      conversationId: convId,
      senderEmail,
      recipientEmails: pushMembers,
      body: bodyRaw,
      mediaType: mediaUrl ? mediaType : null,
      listingShare: listingShareToStore,
      isGroup: true,
    });
    res.json({
      success: true,
      message: {
        id: msg.id,
        senderId: msg.sender_id,
        body: msg.body,
        mediaType: msg.media_type || null,
        mediaUrl: msg.media_url || null,
        listingId: msg.listing_id != null ? String(msg.listing_id) : null,
        listingShare: msg.is_listing_share === true,
        createdAt: msg.created_at,
        isMe: true,
      },
    });
  } catch (err) {
    console.error('POST /api/chat/group-messages:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== PROFILE REVIEWS ====================
// POST /api/improvements-feedback – save product improvement suggestions
app.post('/api/improvements-feedback', async (req, res) => {
  try {
    const {
      rating,
      improvement_text,
      created_by_subscription_id,
      created_by_email,
      created_by_name,
      created_by_subscription_type,
      created_by_subscriber_number,
      source_screen,
    } = req.body || {};

    const numRating = rating != null ? parseInt(rating, 10) : null;
    if (numRating == null || Number.isNaN(numRating) || numRating < 1 || numRating > 5) {
      return res.status(400).json({ success: false, error: 'rating must be 1–5' });
    }

    const improvementText = improvement_text != null ? String(improvement_text).trim() : '';
    if (!improvementText) {
      return res.status(400).json({ success: false, error: 'improvement_text is required' });
    }

    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const creatorSubId =
      created_by_subscription_id && uuidRegex.test(String(created_by_subscription_id).trim())
        ? String(created_by_subscription_id).trim()
        : null;

    let creatorEmail =
      created_by_email && String(created_by_email).trim()
        ? String(created_by_email).trim().toLowerCase()
        : null;
    let creatorName =
      created_by_name && String(created_by_name).trim()
        ? String(created_by_name).trim()
        : null;
    let creatorType =
      created_by_subscription_type && String(created_by_subscription_type).trim()
        ? String(created_by_subscription_type).trim().toLowerCase()
        : null;
    let creatorSubscriberNumber =
      created_by_subscriber_number && String(created_by_subscriber_number).trim()
        ? String(created_by_subscriber_number).trim()
        : null;

    // Prefer canonical identity fields from subscriptions when we have a valid subscription id.
    if (creatorSubId) {
      const { data: sub } = await supabase
        .from('subscriptions')
        .select(
          'id, email, subscription_type, subscriber_number, name, contact_person_name, business_name, broker_office_name, profile_picture_url, company_logo_url',
        )
        .eq('id', creatorSubId)
        .maybeSingle();
      if (sub) {
        const { name } = getSubscriptionDisplayNameAndImage(sub);
        if (sub.email && String(sub.email).trim()) creatorEmail = String(sub.email).trim().toLowerCase();
        if (sub.subscription_type && String(sub.subscription_type).trim()) {
          creatorType = String(sub.subscription_type).trim().toLowerCase();
        }
        if (sub.subscriber_number && String(sub.subscriber_number).trim()) {
          creatorSubscriberNumber = String(sub.subscriber_number).trim();
        }
        if (name) creatorName = name;
      }
    }

    const rowToInsert = {
      rating: numRating,
      improvement_text: improvementText,
      created_by_subscription_id: creatorSubId,
      created_by_email: creatorEmail,
      created_by_name: creatorName,
      created_by_subscription_type: creatorType,
      created_by_subscriber_number: creatorSubscriberNumber,
      source_screen:
        source_screen && String(source_screen).trim() ? String(source_screen).trim() : 'feedbackSuggestion',
    };

    const { data: inserted, error } = await supabase
      .from('improvements_feedback')
      .insert(rowToInsert)
      .select(
        'id, rating, improvement_text, created_by_subscription_id, created_by_email, created_by_name, created_by_subscription_type, created_by_subscriber_number, source_screen, created_at',
      )
      .single();

    if (error) {
      console.error('POST /api/improvements-feedback error:', error);
      return res.status(500).json({ success: false, error: error.message });
    }

    return res.json({ success: true, feedback: inserted });
  } catch (err) {
    console.error('POST /api/improvements-feedback:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/company-reports — report a company profile (saved to company_reports)
app.post('/api/company-reports', async (req, res) => {
  try {
    const body = req.body || {};
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let reportedSubscriptionId =
      body.reported_subscription_id && uuidRegex.test(String(body.reported_subscription_id).trim())
        ? String(body.reported_subscription_id).trim()
        : null;
    if (!reportedSubscriptionId && body.reported_user) {
      // Chat knows the other person by e-mail.
      const reported = await accountSafety.resolveSubscription(body.reported_user);
      reportedSubscriptionId = reported?.id || null;
    }
    if (!reportedSubscriptionId) {
      return res.status(400).json({
        success: false,
        error: 'reported_subscription_id (uuid) is required',
      });
    }

    const reasonKeysIn = Array.isArray(body.reason_keys) ? body.reason_keys : [];
    const subjectTypeRaw = String(body.subject_type || 'company')
      .trim()
      .toLowerCase();
    const subject_type =
      subjectTypeRaw === 'broker'
        ? 'broker'
        : subjectTypeRaw === 'professional'
          ? 'professional'
          : subjectTypeRaw === 'bnb'
            ? 'bnb'
            : subjectTypeRaw === 'content'
              ? 'content'
          : 'company';

    // A specific comment, chat message or story inside the app.
    const content_type =
      subject_type === 'content' &&
      ['comment', 'chat', 'story'].includes(String(body.content_type || ''))
        ? String(body.content_type)
        : null;
    const content_id =
      content_type && body.content_id != null
        ? String(body.content_id).trim().slice(0, 200) || null
        : null;

    const allowedCompany = new Set([
      'construction_quality',
      'delivery_deadline',
      'apartment_spec',
      'plan_changed_no_notice',
      'marketing_promises',
      'other',
    ]);
    const allowedProfessional = new Set([
      'fictitious_listing',
      'listing_error',
      'listing_not_current',
      'wrong_phone_in_listing',
      'offensive_content',
      'other',
    ]);
    /** Figma 34:9182 — broker profile דווח על מתווך זה */
    const allowedBroker = new Set([
      'fictitious_listing',
      'listing_error',
      'listing_not_current',
      'wrong_phone_in_listing',
      'offensive_content',
      'broker_exclusivity_deadline',
      'price_or_details_mismatch',
      'business_listing_as_private',
      'other',
    ]);
    /** Figma 5:413570 — BnB profile report drawer */
    const allowedBnb = new Set([
      'fictitious_listing',
      'listing_error',
      'wrong_phone_in_listing',
      'offensive_content',
      'fraud',
      'other',
    ]);
    const allowedContent = new Set([
      'offensive_content',
      'harassment',
      'sexual_content',
      'spam',
      'fraud',
      'other',
    ]);
    const allowed =
      subject_type === 'content'
        ? allowedContent
        : subject_type === 'broker'
        ? allowedBroker
        : subject_type === 'professional'
          ? allowedProfessional
          : subject_type === 'bnb'
            ? allowedBnb
          : allowedCompany;

    const reason_keys = [
      ...new Set(
        reasonKeysIn
          .map(k => String(k || '').trim())
          .filter(k => allowed.has(k)),
      ),
    ];

    const description =
      body.description != null ? String(body.description).trim() : '';
    if (reason_keys.length === 0 && !description) {
      return res.status(400).json({
        success: false,
        error: 'Select at least one reason or enter a description',
      });
    }

    const reporter_name =
      body.reporter_name != null && String(body.reporter_name).trim()
        ? String(body.reporter_name).trim()
        : null;
    const reporter_email =
      body.reporter_email != null && String(body.reporter_email).trim()
        ? String(body.reporter_email).trim().toLowerCase()
        : null;
    if (!reporter_name || !reporter_email) {
      return res.status(400).json({
        success: false,
        error: 'reporter_name and reporter_email are required',
      });
    }

    const reporter_phone =
      body.reporter_phone != null && String(body.reporter_phone).trim()
        ? String(body.reporter_phone).trim()
        : null;

    const reported_listing_id =
      body.reported_listing_id && uuidRegex.test(String(body.reported_listing_id).trim())
        ? String(body.reported_listing_id).trim()
        : null;

    const reporter_subscription_id =
      body.reporter_subscription_id &&
      uuidRegex.test(String(body.reporter_subscription_id).trim())
        ? String(body.reporter_subscription_id).trim()
        : null;

    const company_display_name =
      body.company_display_name != null && String(body.company_display_name).trim()
        ? String(body.company_display_name).trim()
        : null;

    const row = {
      reported_subscription_id: reportedSubscriptionId,
      reported_listing_id,
      company_display_name,
      subject_type,
      reason_keys,
      description: description || null,
      reporter_name,
      reporter_phone,
      reporter_email,
      reporter_subscription_id,
      ...(content_type ? { content_type, content_id } : {}),
    };

    const { data: inserted, error } = await supabase
      .from('company_reports')
      .insert(row)
      .select(
        'id, created_at, reported_subscription_id, reported_listing_id, subject_type, reason_keys, description, reporter_email',
      )
      .single();

    if (error) {
      console.error('POST /api/company-reports error:', error);
      const msg = error.message || 'insert failed';
      if (/relation|does not exist|schema cache/i.test(msg)) {
        return res.status(503).json({
          success: false,
          error:
            'Reports table not ready. Run migration-company-reports.sql in Supabase.',
        });
      }
      return res.status(500).json({ success: false, error: msg });
    }

    await accountSafety.notifyModerators(
      'PI: דיווח חדש',
      [
        ['סוג', content_type || subject_type],
        ['על מי', `${company_display_name || ''} (${reportedSubscriptionId})`],
        ['מודעה', reported_listing_id],
        ['מזהה התוכן', content_id],
        ['סיבות', reason_keys.join(', ')],
        ['תיאור', description],
        ['המדווח', [reporter_name, reporter_email, reporter_phone].filter(Boolean).join(', ')],
      ],
      reporter_email,
    );

    return res.json({ success: true, report: inserted });
  } catch (err) {
    console.error('POST /api/company-reports:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

const FOLLOW_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const normalizeFollowSubId = value => {
  const s = value != null ? String(value).trim() : '';
  return s && FOLLOW_UUID_REGEX.test(s) ? s : null;
};
const followTypeLabel = type => {
  const t = String(type || '')
    .trim()
    .toLowerCase();
  if (t === 'broker') return 'תיווך';
  if (t === 'company') return 'חברה';
  if (t === 'business') return 'עסק';
  if (t === 'project_marketer') return 'משווק פרויקטים';
  if (t === 'professional') return 'מקצועי';
  return 'משתמש';
};

// POST /api/follows/request – create or refresh a follow request
app.post('/api/follows/request', async (req, res) => {
  try {
    const requesterId = normalizeFollowSubId(req.body?.requester_subscription_id);
    const targetId = normalizeFollowSubId(req.body?.target_subscription_id);
    if (!requesterId || !targetId) {
      return res.status(400).json({
        success: false,
        error: 'requester_subscription_id and target_subscription_id are required',
      });
    }
    if (requesterId === targetId) {
      return res.status(400).json({ success: false, error: 'cannot follow yourself' });
    }

    const { data: targetSub, error: targetSubErr } = await supabase
      .from('subscriptions')
      .select('id')
      .eq('id', targetId)
      .maybeSingle();
    if (targetSubErr) {
      return res.status(500).json({ success: false, error: targetSubErr.message });
    }
    if (!targetSub) {
      return res.status(404).json({
        success: false,
        error: 'target account not found',
      });
    }

    const { data: alreadyFollow } = await supabase
      .from('user_follows')
      .select('follower_subscription_id')
      .eq('follower_subscription_id', requesterId)
      .eq('following_subscription_id', targetId)
      .maybeSingle();
    if (alreadyFollow) {
      return res.json({ success: true, already_following: true, request: null });
    }

    const { data: row, error } = await supabase
      .from('user_follow_requests')
      .upsert(
        {
          requester_subscription_id: requesterId,
          target_subscription_id: targetId,
          status: 'pending',
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'requester_subscription_id,target_subscription_id' },
      )
      .select(
        'id, requester_subscription_id, target_subscription_id, status, created_at, updated_at',
      )
      .single();

    if (error) {
      return res.status(500).json({ success: false, error: error.message });
    }
    return res.json({ success: true, already_following: false, request: row });
  } catch (err) {
    console.error('POST /api/follows/request:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/follows/requests/respond – accept/reject incoming request
app.post('/api/follows/requests/respond', async (req, res) => {
  try {
    const requestId = req.body?.request_id ? String(req.body.request_id).trim() : '';
    const actorId = normalizeFollowSubId(req.body?.actor_subscription_id);
    const action = String(req.body?.action || '')
      .trim()
      .toLowerCase();
    if (!requestId || !actorId || !['accept', 'reject'].includes(action)) {
      return res.status(400).json({ success: false, error: 'request_id, actor_subscription_id and valid action are required' });
    }

    const { data: reqRow, error: reqErr } = await supabase
      .from('user_follow_requests')
      .select('id, requester_subscription_id, target_subscription_id, status')
      .eq('id', requestId)
      .maybeSingle();
    if (reqErr) return res.status(500).json({ success: false, error: reqErr.message });
    if (!reqRow) return res.status(404).json({ success: false, error: 'request not found' });
    if (String(reqRow.target_subscription_id) !== actorId) {
      return res.status(403).json({ success: false, error: 'not allowed to respond this request' });
    }
    if (reqRow.status !== 'pending') {
      return res.json({ success: true, request: reqRow, already_resolved: true });
    }

    if (action === 'accept') {
      const { error: followErr } = await supabase
        .from('user_follows')
        .upsert(
          {
            follower_subscription_id: reqRow.requester_subscription_id,
            following_subscription_id: reqRow.target_subscription_id,
          },
          { onConflict: 'follower_subscription_id,following_subscription_id' },
        );
      if (followErr) return res.status(500).json({ success: false, error: followErr.message });
    }

    const nextStatus = action === 'accept' ? 'accepted' : 'rejected';
    const { data: updated, error: updErr } = await supabase
      .from('user_follow_requests')
      .update({ status: nextStatus, updated_at: new Date().toISOString() })
      .eq('id', requestId)
      .select('id, requester_subscription_id, target_subscription_id, status, created_at, updated_at')
      .single();
    if (updErr) return res.status(500).json({ success: false, error: updErr.message });
    return res.json({ success: true, request: updated });
  } catch (err) {
    console.error('POST /api/follows/requests/respond:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/follows/requests/cancel – requester withdraws a pending outgoing follow request
app.post('/api/follows/requests/cancel', async (req, res) => {
  try {
    const requesterId = normalizeFollowSubId(req.body?.requester_subscription_id);
    const targetId = normalizeFollowSubId(req.body?.target_subscription_id);
    if (!requesterId || !targetId) {
      return res.status(400).json({
        success: false,
        error: 'requester_subscription_id and target_subscription_id are required',
      });
    }
    if (requesterId === targetId) {
      return res.status(400).json({ success: false, error: 'invalid target' });
    }
    const { data: deleted, error: delErr } = await supabase
      .from('user_follow_requests')
      .delete()
      .eq('requester_subscription_id', requesterId)
      .eq('target_subscription_id', targetId)
      .eq('status', 'pending')
      .select('id');
    if (delErr) {
      return res.status(500).json({ success: false, error: delErr.message });
    }
    if (!Array.isArray(deleted) || deleted.length === 0) {
      return res.json({ success: true, cancelled: false });
    }
    return res.json({ success: true, cancelled: true, id: deleted[0]?.id || null });
  } catch (err) {
    console.error('POST /api/follows/requests/cancel:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/follows/unfollow – remove follow relation
app.post('/api/follows/unfollow', async (req, res) => {
  try {
    const followerId = normalizeFollowSubId(req.body?.follower_subscription_id);
    const followingId = normalizeFollowSubId(req.body?.following_subscription_id);
    if (!followerId || !followingId) {
      return res.status(400).json({
        success: false,
        error: 'follower_subscription_id and following_subscription_id are required',
      });
    }
    if (followerId === followingId) {
      return res.status(400).json({success: false, error: 'cannot unfollow yourself'});
    }

    const {error} = await supabase
      .from('user_follows')
      .delete()
      .eq('follower_subscription_id', followerId)
      .eq('following_subscription_id', followingId);
    if (error) return res.status(500).json({success: false, error: error.message});

    return res.json({success: true});
  } catch (err) {
    console.error('POST /api/follows/unfollow:', err);
    return res.status(500).json({success: false, error: err.message});
  }
});

// GET /api/follows/status?viewer_id=...&target_id=...
app.get('/api/follows/status', async (req, res) => {
  try {
    const viewerId = normalizeFollowSubId(req.query?.viewer_id);
    const targetId = normalizeFollowSubId(req.query?.target_id);
    if (!viewerId || !targetId) {
      return res.status(400).json({ success: false, error: 'viewer_id and target_id are required' });
    }
    if (viewerId === targetId) {
      return res.json({
        success: true,
        is_self: true,
        is_following: false,
        has_pending_request: false,
      });
    }

    const { data: followRow } = await supabase
      .from('user_follows')
      .select('follower_subscription_id')
      .eq('follower_subscription_id', viewerId)
      .eq('following_subscription_id', targetId)
      .maybeSingle();
    const { data: pendingRow } = await supabase
      .from('user_follow_requests')
      .select('id')
      .eq('requester_subscription_id', viewerId)
      .eq('target_subscription_id', targetId)
      .eq('status', 'pending')
      .maybeSingle();

    return res.json({
      success: true,
      is_self: false,
      is_following: !!followRow,
      has_pending_request: !!pendingRow,
    });
  } catch (err) {
    console.error('GET /api/follows/status:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/follows/status-batch — { viewer_id, target_ids: string[] }
// Returns per-target is_following / has_pending_request for the viewer.
app.post('/api/follows/status-batch', async (req, res) => {
  try {
    const viewerId = normalizeFollowSubId(req.body?.viewer_id);
    const rawIds = req.body?.target_ids;
    const list = Array.isArray(rawIds) ? rawIds : [];
    if (!viewerId) {
      return res.status(400).json({success: false, error: 'viewer_id is required'});
    }
    const targetIds = [
      ...new Set(
        list
          .map(x => (x != null ? String(x).trim() : ''))
          .filter(s => s !== '' && s !== viewerId)
          .slice(0, 200),
      ),
    ];
    if (targetIds.length === 0) {
      return res.json({success: true, status: {}});
    }

    const [{data: followRows}, {data: pendingRows}] = await Promise.all([
      supabase
        .from('user_follows')
        .select('following_subscription_id')
        .eq('follower_subscription_id', viewerId)
        .in('following_subscription_id', targetIds),
      supabase
        .from('user_follow_requests')
        .select('target_subscription_id')
        .eq('requester_subscription_id', viewerId)
        .eq('status', 'pending')
        .in('target_subscription_id', targetIds),
    ]);

    const status = {};
    for (const id of targetIds) {
      status[id] = {is_following: false, has_pending_request: false};
    }
    for (const row of followRows || []) {
      const tid = String(row?.following_subscription_id || '').trim();
      if (status[tid]) status[tid].is_following = true;
    }
    for (const row of pendingRows || []) {
      const tid = String(row?.target_subscription_id || '').trim();
      if (status[tid]) status[tid].has_pending_request = true;
    }

    return res.json({success: true, status});
  } catch (err) {
    console.error('POST /api/follows/status-batch:', err);
    return res.status(500).json({success: false, error: err.message});
  }
});

// POST /api/follows/mutual-batch — { viewer_id, target_ids: string[] }
// For each target: true iff both follow each other in user_follows and no pending request from viewer.
app.post('/api/follows/mutual-batch', async (req, res) => {
  try {
    const viewerId = normalizeFollowSubId(req.body?.viewer_id);
    const rawIds = req.body?.target_ids;
    const list = Array.isArray(rawIds) ? rawIds : [];
    if (!viewerId) {
      return res.status(400).json({ success: false, error: 'viewer_id is required' });
    }
    const targetIds = [
      ...new Set(
        list
          .map(x => (x != null ? String(x).trim() : ''))
          .filter(s => s !== '' && s !== viewerId)
          .slice(0, 200),
      ),
    ];
    if (targetIds.length === 0) {
      return res.json({ success: true, mutual: {} });
    }

    const [{ data: iFollow }, { data: theyFollow }, { data: pendingOut }] = await Promise.all([
      supabase
        .from('user_follows')
        .select('following_subscription_id')
        .eq('follower_subscription_id', viewerId)
        .in('following_subscription_id', targetIds),
      supabase
        .from('user_follows')
        .select('follower_subscription_id')
        .eq('following_subscription_id', viewerId)
        .in('follower_subscription_id', targetIds),
      supabase
        .from('user_follow_requests')
        .select('target_subscription_id')
        .eq('requester_subscription_id', viewerId)
        .eq('status', 'pending')
        .in('target_subscription_id', targetIds),
    ]);

    const iFollowSet = new Set(
      (iFollow || [])
        .map(r => String(r?.following_subscription_id || ''))
        .filter(Boolean),
    );
    const theyFollowSet = new Set(
      (theyFollow || [])
        .map(r => String(r?.follower_subscription_id || ''))
        .filter(Boolean),
    );
    const pendingSet = new Set(
      (pendingOut || [])
        .map(r => String(r?.target_subscription_id || ''))
        .filter(Boolean),
    );

    const mutual = {};
    for (const id of targetIds) {
      if (
        iFollowSet.has(id) &&
        theyFollowSet.has(id) &&
        !pendingSet.has(id)
      ) {
        mutual[id] = true;
      }
    }
    return res.json({ success: true, mutual });
  } catch (err) {
    console.error('POST /api/follows/mutual-batch:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/follows/stats?user_id=...
app.get('/api/follows/stats', async (req, res) => {
  try {
    const userId = normalizeFollowSubId(req.query?.user_id);
    if (!userId) {
      return res.status(400).json({ success: false, error: 'user_id is required' });
    }

    const [
      { count: followers },
      { count: following },
      { count: pendingRequests },
      { count: followingOutgoingPending },
    ] = await Promise.all([
      supabase
        .from('user_follows')
        .select('following_subscription_id', { count: 'exact', head: true })
        .eq('following_subscription_id', userId),
      supabase
        .from('user_follows')
        .select('follower_subscription_id', { count: 'exact', head: true })
        .eq('follower_subscription_id', userId),
      supabase
        .from('user_follow_requests')
        .select('id', { count: 'exact', head: true })
        .eq('target_subscription_id', userId)
        .eq('status', 'pending'),
      supabase
        .from('user_follow_requests')
        .select('id', { count: 'exact', head: true })
        .eq('requester_subscription_id', userId)
        .eq('status', 'pending'),
    ]);

    let likes = 0;
    try {
      const { data: likesRows } = await supabase
        .from('ads')
        .select('post_like_count')
        .eq('subscription_id', userId);
      likes = (likesRows || []).reduce(
        (sum, row) => sum + (Number(row?.post_like_count) || 0),
        0,
      );
    } catch (_) {}

    let mutualFollows = 0;
    try {
      const [{ data: whoFollowsMe }, { data: whoIFollow }] = await Promise.all([
        supabase
          .from('user_follows')
          .select('follower_subscription_id')
          .eq('following_subscription_id', userId),
        supabase
          .from('user_follows')
          .select('following_subscription_id')
          .eq('follower_subscription_id', userId),
      ]);
      const followerSet = new Set(
        (whoFollowsMe || [])
          .map(r => String(r?.follower_subscription_id || ''))
          .filter(Boolean),
      );
      (whoIFollow || []).forEach(r => {
        const id = String(r?.following_subscription_id || '');
        if (id && followerSet.has(id)) {
          mutualFollows += 1;
        }
      });
    } catch (_) {
      mutualFollows = 0;
    }

    return res.json({
      success: true,
      stats: {
        likes,
        followers: Number(followers || 0),
        // user_follows only (accepted). Pending outgoing requests are in following_outgoing_pending.
        following: Number(following || 0),
        pending_requests: Number(pendingRequests || 0),
        following_outgoing_pending: Number(followingOutgoingPending || 0),
        /** You follow them and they follow you (for עוקבים / highlights). */
        mutual_follows: Number(mutualFollows || 0),
      },
    });
  } catch (err) {
    console.error('GET /api/follows/stats:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/follows/hub?user_id=...&viewer_id=...&tab=requests|followers|following&q=...
app.get('/api/follows/hub', async (req, res) => {
  try {
    const userId = normalizeFollowSubId(req.query?.user_id);
    const viewerId = normalizeFollowSubId(req.query?.viewer_id);
    const tab = String(req.query?.tab || 'followers')
      .trim()
      .toLowerCase();
    const q = String(req.query?.q || '')
      .trim()
      .toLowerCase();
    if (!userId) return res.status(400).json({ success: false, error: 'user_id is required' });
    if (!['requests', 'followers', 'following', 'likes'].includes(tab)) {
      return res.status(400).json({ success: false, error: 'tab must be requests|followers|following|likes' });
    }
    if (tab === 'requests' && viewerId !== userId) {
      return res.status(403).json({ success: false, error: 'requests are private to account owner' });
    }

    let relationRows = [];
    if (tab === 'likes') {
      // Everyone who liked any of this profile's POSTS (post likes only, not ad favorites).
      const { data: ownAds, error: adsErr } = await supabase
        .from('ads')
        .select('id')
        .eq('subscription_id', userId);
      if (adsErr) return res.status(500).json({ success: false, error: adsErr.message });
      const ownAdIds = (ownAds || []).map(r => r.id).filter(Boolean);
      if (ownAdIds.length === 0) {
        return res.json({ success: true, tab, rows: [] });
      }
      const { data: postLikeRows } = await supabase
        .from('post_likes')
        .select('user_id, created_at')
        .in('ad_id', ownAdIds);
      const byLiker = new Map();
      (postLikeRows || []).forEach(r => {
        const likerId = r?.user_id != null ? String(r.user_id) : '';
        if (!likerId) return;
        const existing = byLiker.get(likerId);
        // Keep the most recent like timestamp per liker.
        if (!existing || new Date(r.created_at) > new Date(existing.created_at)) {
          byLiker.set(likerId, { user_id: r.user_id, created_at: r.created_at });
        }
      });
      relationRows = [...byLiker.values()].sort(
        (a, b) => new Date(b.created_at) - new Date(a.created_at),
      );
    } else if (tab === 'followers') {
      const { data, error } = await supabase
        .from('user_follows')
        .select('follower_subscription_id, created_at')
        .eq('following_subscription_id', userId)
        .order('created_at', { ascending: false });
      if (error) return res.status(500).json({ success: false, error: error.message });
      relationRows = data || [];
    } else if (tab === 'following') {
      const { data: followRows, error: fErr } = await supabase
            .from('user_follows')
            .select('following_subscription_id, created_at')
            .eq('follower_subscription_id', userId)
        .order('created_at', { ascending: false });
      if (fErr) {
        return res.status(500).json({ success: false, error: fErr.message });
      }
      const acceptedRows = (followRows || []).map(r => ({
        following_subscription_id: r.following_subscription_id,
        created_at: r.created_at,
        pending_request_id: null,
      }));
      const acceptedIds = new Set(
        acceptedRows
          .map(r => String(r.following_subscription_id || ''))
          .filter(Boolean),
      );
      // Own hub: also list pending outgoing requests so "עקוב" is visible in עוקב.
      let pendingRows = [];
      if (viewerId && viewerId === userId) {
        const { data: pendingOut, error: pErr } = await supabase
            .from('user_follow_requests')
            .select('id, target_subscription_id, created_at')
            .eq('requester_subscription_id', userId)
            .eq('status', 'pending')
          .order('created_at', { ascending: false });
      if (pErr) {
        return res.status(500).json({ success: false, error: pErr.message });
      }
        pendingRows = (pendingOut || [])
          .filter(r => {
            const tid = String(r?.target_subscription_id || '');
            return tid && !acceptedIds.has(tid);
          })
          .map(r => ({
            following_subscription_id: r.target_subscription_id,
            created_at: r.created_at,
            pending_request_id: r.id,
          }));
        }
      relationRows = [...pendingRows, ...acceptedRows];
    } else {
      const { data, error } = await supabase
        .from('user_follow_requests')
        .select('id, requester_subscription_id, created_at')
        .eq('target_subscription_id', userId)
        .eq('status', 'pending')
        .order('created_at', { ascending: false });
      if (error) return res.status(500).json({ success: false, error: error.message });
      relationRows = data || [];
    }

    const idField =
      tab === 'followers'
        ? 'follower_subscription_id'
        : tab === 'following'
          ? 'following_subscription_id'
          : tab === 'likes'
            ? 'user_id'
          : 'requester_subscription_id';
    const idsInOrder = relationRows.map(r => String(r[idField] || '').trim()).filter(Boolean);
    const uniqueIds = [...new Set(idsInOrder)];
    if (uniqueIds.length === 0) {
      return res.json({ success: true, tab, rows: [] });
    }

    const uuidIds = uniqueIds.filter(id => FOLLOW_UUID_REGEX.test(id));
    const emailIds = uniqueIds
      .filter(id => !FOLLOW_UUID_REGEX.test(id) && id.includes('@'))
      .map(id => normalizeSubscriptionEmail(id))
      .filter(Boolean);

    const hubSubSelect =
      'id, email, subscription_type, name, contact_person_name, business_name, broker_office_name, profile_picture_url, company_logo_url';
    const [subsByIdRes, subsByEmailRes] = await Promise.all([
      uuidIds.length
        ? supabase.from('subscriptions').select(hubSubSelect).in('id', uuidIds)
        : Promise.resolve({ data: [], error: null }),
      emailIds.length
        ? supabase.from('subscriptions').select(hubSubSelect).in('email', emailIds)
        : Promise.resolve({ data: [], error: null }),
    ]);
    if (subsByIdRes.error) {
      return res.status(500).json({ success: false, error: subsByIdRes.error.message });
    }
    if (subsByEmailRes.error) {
      return res.status(500).json({ success: false, error: subsByEmailRes.error.message });
    }
    const byId = {};
    const byEmail = {};
    [...(subsByIdRes.data || []), ...(subsByEmailRes.data || [])].forEach(s => {
      if (!s?.id) return;
      byId[String(s.id)] = s;
      if (s.email) byEmail[normalizeSubscriptionEmail(s.email)] = s;
    });
    const resolveHubSub = rawId => {
      const id = String(rawId || '').trim();
      if (!id) return null;
      if (byId[id]) return byId[id];
      return byEmail[normalizeSubscriptionEmail(id)] || null;
    };
    const canonicalIds = [
      ...new Set(
        uniqueIds
          .map(rawId => {
            const sub = resolveHubSub(rawId);
            return sub?.id ? String(sub.id) : null;
          })
          .filter(Boolean),
      ),
    ];
    if (canonicalIds.length === 0) {
      return res.json({ success: true, tab, rows: [] });
    }

    /** Subset of uniqueIds who follow `userId` (the profile) — for mutual on the "following" tab. */
    const theyFollowUserIdSet = new Set();
    {
      const { data: theyFollowMe } = await supabase
        .from('user_follows')
        .select('follower_subscription_id')
        .eq('following_subscription_id', userId)
        .in('follower_subscription_id', canonicalIds);
      (theyFollowMe || []).forEach(r => {
        const sid = String(r?.follower_subscription_id || '');
        if (sid) {
          theyFollowUserIdSet.add(sid);
        }
      });
    }

    const viewerFollowingSet = new Set();
    const viewerPendingSet = new Set();
    const viewerRatingAvgByTargetId = {};
    if (viewerId) {
      const { data: viewerFollowing } = await supabase
        .from('user_follows')
        .select('following_subscription_id')
        .eq('follower_subscription_id', viewerId)
        .in('following_subscription_id', canonicalIds);
      (viewerFollowing || []).forEach(r =>
        viewerFollowingSet.add(String(r.following_subscription_id)),
      );

      const { data: viewerPending } = await supabase
        .from('user_follow_requests')
        .select('target_subscription_id')
        .eq('requester_subscription_id', viewerId)
        .eq('status', 'pending')
        .in('target_subscription_id', canonicalIds);
      (viewerPending || []).forEach(r => {
        const tid = String(r.target_subscription_id || '');
        // If already following, ignore a leftover pending request so the hub still lists them.
        if (tid && !viewerFollowingSet.has(tid)) {
          viewerPendingSet.add(tid);
        }
      });

      const { data: viewerRatings } = await supabase
        .from('profile_reviews')
        .select('target_subscription_id, rating')
        .eq('reviewer_subscription_id', viewerId)
        .in('target_subscription_id', canonicalIds);
      const agg = {};
      (viewerRatings || []).forEach(r => {
        const target = String(r?.target_subscription_id || '');
        if (!target) return;
        if (!agg[target]) agg[target] = { sum: 0, count: 0 };
        agg[target].sum += Number(r?.rating) || 0;
        agg[target].count += 1;
      });
      Object.keys(agg).forEach(target => {
        const { sum, count } = agg[target];
        if (count > 0) viewerRatingAvgByTargetId[target] = sum / count;
      });
    }

    const seenCanonical = new Set();
    const looksLikeEmail = value =>
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
    const isPlaceholderEmail = value => {
      const e = String(value || '').trim().toLowerCase();
      return (
        !e ||
        e === 'broker-placeholder@example.com' ||
        e.includes('placeholder') ||
        e.endsWith('@placeholder.local')
      );
    };
    const rows = idsInOrder
      .map(rawId => {
        const sub = resolveHubSub(rawId);
        if (!sub) return null;
        const id = String(sub.id);
        if (seenCanonical.has(id)) return null;
        seenCanonical.add(id);
        const relation = relationRows.find(
          r =>
            String(r[idField]) === String(rawId) ||
            String(r[idField]) === id,
        );
        const { name: rawName, imageUrl } = getSubscriptionDisplayNameAndImage(sub);
        const cleanName =
          rawName && !looksLikeEmail(rawName) && !isPlaceholderEmail(rawName)
            ? rawName
            : sub.contact_person_name ||
              sub.business_name ||
              sub.broker_office_name ||
              null;
        const name =
          cleanName && !looksLikeEmail(cleanName) && !isPlaceholderEmail(cleanName)
            ? String(cleanName).trim()
            : 'משתמש';
        const email =
          sub.email && !isPlaceholderEmail(sub.email)
            ? String(sub.email).trim()
            : null;
        const subtitle = followTypeLabel(sub?.subscription_type);
        const isSelf = viewerId && viewerId === id;
        const isMutualFollow =
          (tab === 'followers' || tab === 'following') &&
          !!viewerId &&
          viewerId === userId &&
          !viewerPendingSet.has(id) &&
          (tab === 'followers'
            ? !!viewerFollowingSet.has(id) && !!theyFollowUserIdSet.has(id)
            : !!theyFollowUserIdSet.has(id) && !relation?.pending_request_id);
        return {
          id,
          request_id: tab === 'requests' ? relation?.id || null : null,
          /** Following tab: set when this row is an unapproved outgoing follow request. */
          outgoing_follow_pending:
            tab === 'following' && !!relation?.pending_request_id,
          /**
           * Own profile: "followers" — you follow this follower back;
           * "following" — this account also follows you. Not pending-only.
           */
          is_mutual_follow: isMutualFollow,
          name,
          email,
          subtitle,
          subscription_type:
            sub?.subscription_type != null
              ? String(sub.subscription_type).trim().toLowerCase()
              : null,
          viewer_rating_avg:
            viewerRatingAvgByTargetId[id] != null
              ? Number(viewerRatingAvgByTargetId[id])
              : null,
          image_url: imageUrl,
          is_self: !!isSelf,
          is_following_by_viewer: !!viewerFollowingSet.has(id),
          has_pending_request_by_viewer: !!viewerPendingSet.has(id),
          created_at: relation?.created_at || null,
        };
      })
      .filter(Boolean)
      .filter(row => {
        if (!q) return true;
        const hay = `${row.name} ${row.subtitle} ${row.email || ''}`.toLowerCase();
        return hay.includes(q);
      });

    return res.json({ success: true, tab, rows });
  } catch (err) {
    console.error('GET /api/follows/hub:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/reviews?target_subscription_id=uuid – list reviews for a profile
app.get('/api/reviews', async (req, res) => {
  try {
    const targetId = typeof req.query.target_subscription_id === 'string' ? req.query.target_subscription_id.trim() : null;
    if (!targetId) {
      return res.status(400).json({ success: false, error: 'target_subscription_id required' });
    }
    let { data: rows, error } = await supabase
      .from('profile_reviews')
      .select('id, target_subscription_id, listing_id, reviewer_subscription_id, reviewer_name, reviewer_image_url, rating, comment, created_at')
      .eq('target_subscription_id', targetId)
      .order('created_at', { ascending: false });

    if (error && String(error.message || '').includes('listing_id')) {
      const retry = await supabase
        .from('profile_reviews')
        .select('id, target_subscription_id, reviewer_subscription_id, reviewer_name, reviewer_image_url, rating, comment, created_at')
        .eq('target_subscription_id', targetId)
        .order('created_at', { ascending: false });
      rows = retry.data;
      error = retry.error;
    }

    if (error) {
      console.error('GET /api/reviews error:', error);
      return res.status(500).json({ success: false, error: error.message });
    }

    const reviews = rows || [];
    const reviewerIds = [
      ...new Set(
        reviews
          .map(r => r.reviewer_subscription_id)
          .filter(Boolean)
          .map(id => String(id).trim()),
      ),
    ];
    if (reviewerIds.length > 0) {
      const { data: subs } = await supabase
        .from('subscriptions')
        .select('id, name, contact_person_name, subscription_type, business_name, broker_office_name, profile_picture_url, company_logo_url')
        .in('id', reviewerIds);
      const byId = {};
      (subs || []).forEach(s => { byId[s.id] = s; });
      reviews.forEach(r => {
        if (!r.reviewer_subscription_id) return;
        const sub = byId[r.reviewer_subscription_id];
        if (!sub) return;
        const { name, imageUrl } = getSubscriptionDisplayNameAndImage(sub);
        if (name && !r.reviewer_name) r.reviewer_name = name;
        if (imageUrl && !r.reviewer_image_url) r.reviewer_image_url = imageUrl;
        if (sub.subscription_type) {
          r.reviewer_subscription_type = String(sub.subscription_type)
            .trim()
            .toLowerCase();
        }
      });
    }
    res.json({ success: true, reviews });
  } catch (err) {
    console.error('GET /api/reviews:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Helper: get display name and image URL for a subscription (all 4 types: broker, company, professional, user)
function getSubscriptionDisplayNameAndImage(sub) {
  if (!sub) return { name: null, imageUrl: null };
  const type = (sub.subscription_type || '').toLowerCase();
  const name = subscriptionDisplayNameFromRow(sub);
  const imageUrl = subscriptionAvatarUrlFromRow(sub);
  return {
    name: name && String(name).trim() ? String(name).trim() : null,
    imageUrl: imageUrl && String(imageUrl).trim() ? String(imageUrl).trim() : null,
  };
}

// POST /api/reviews – add a review (rating 1–5 + optional comment)
app.post('/api/reviews', async (req, res) => {
  try {
    const {
      target_subscription_id,
      rating,
      comment,
      reviewer_name,
      reviewer_image_url,
      reviewer_subscription_id,
      listing_id: listingIdRaw,
    } = req.body || {};
    const targetId = target_subscription_id && String(target_subscription_id).trim() ? String(target_subscription_id).trim() : null;
    if (!targetId) {
      return res.status(400).json({ success: false, error: 'target_subscription_id required' });
    }
    const uuidRegexReviews = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    let listingIdForReview = null;
    if (listingIdRaw != null && String(listingIdRaw).trim() !== '') {
      const cand = String(listingIdRaw).trim();
      if (uuidRegexReviews.test(cand)) {
        const { data: adRow, error: adErr } = await supabase
          .from('ads')
          .select('id, subscription_id, owner_id')
          .eq('id', cand)
          .maybeSingle();
        if (!adErr && adRow?.id) {
          const sub = adRow.subscription_id != null ? String(adRow.subscription_id).trim() : '';
          const owner = adRow.owner_id != null ? String(adRow.owner_id).trim() : '';
          if (
            (sub && sub === targetId) ||
            (owner && owner === targetId)
          ) {
            listingIdForReview = cand;
          }
        }
      }
    }
    const commentStr = comment != null ? String(comment).trim() : '';
    const parsedRating =
      rating != null && rating !== '' ? parseInt(rating, 10) : null;
    // 0 / empty = no stars (BnB private comments). Only 1–5 count as a rating.
    const hasStarRating =
      parsedRating != null &&
      !isNaN(parsedRating) &&
      parsedRating >= 1 &&
      parsedRating <= 5;
    if (hasOffensiveText(commentStr)) {
      return res.status(422).json({ success: false, error: CONTENT_BLOCKED_MESSAGE });
    }
    if (!hasStarRating && !commentStr) {
      return res.status(400).json({
        success: false,
        error: 'rating must be 1–5 or a comment is required',
      });
    }
    const numRating = hasStarRating ? parsedRating : null;
    const rawReviewerSubId = reviewer_subscription_id && String(reviewer_subscription_id).trim() ? String(reviewer_subscription_id).trim() : null;
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let reviewerSubId = rawReviewerSubId && uuidRegex.test(rawReviewerSubId) ? rawReviewerSubId : null;

    let finalReviewerName = reviewer_name && String(reviewer_name).trim() ? String(reviewer_name).trim() : null;
    let finalReviewerImageUrl = reviewer_image_url && String(reviewer_image_url).trim() ? String(reviewer_image_url).trim() : null;

    if (reviewerSubId) {
      const { data: sub, error: subError } = await supabase
        .from('subscriptions')
        .select('name, contact_person_name, subscription_type, business_name, broker_office_name, profile_picture_url, company_logo_url')
        .eq('id', reviewerSubId)
        .maybeSingle();
      // An id that belongs to no account must not skip the guest limits.
      if (!sub && !subError) reviewerSubId = null;
      const { name, imageUrl } = getSubscriptionDisplayNameAndImage(sub);
      if (name) finalReviewerName = name;
      if (imageUrl) finalReviewerImageUrl = imageUrl;
    }

    let guestColumns = null;
    if (!reviewerSubId) {
      const guest = await checkGuestReview(supabase, req, targetId);
      if (guest.error) {
        return res.status(guest.status).json({ success: false, error: guest.error });
      }
      guestColumns = guest.columns;
      finalReviewerName = GUEST_REVIEWER_NAME;
      finalReviewerImageUrl = null;
    }

    const insertPayload = {
      target_subscription_id: targetId,
      reviewer_subscription_id: reviewerSubId || null,
      rating: numRating,
      comment: commentStr || null,
      reviewer_name: finalReviewerName,
      reviewer_image_url: finalReviewerImageUrl,
      ...guestColumns,
    };
    if (listingIdForReview) {
      insertPayload.listing_id = listingIdForReview;
    }

    let { data: row, error } = await supabase
      .from('profile_reviews')
      .insert(insertPayload)
      .select('id, target_subscription_id, listing_id, reviewer_subscription_id, reviewer_name, reviewer_image_url, rating, comment, created_at')
      .single();

    if (
      error &&
      insertPayload.listing_id &&
      (String(error.message || '').includes('listing_id') ||
        String(error.message || '').includes('schema cache'))
    ) {
      const fallbackPayload = { ...insertPayload };
      delete fallbackPayload.listing_id;
      const retry = await supabase
        .from('profile_reviews')
        .insert(fallbackPayload)
        .select('id, target_subscription_id, reviewer_subscription_id, reviewer_name, reviewer_image_url, rating, comment, created_at')
        .single();
      row = retry.data;
      error = retry.error;
    }

    if (error) {
      if (isDuplicateGuestReview(error)) {
        return res.status(409).json({ success: false, error: DUPLICATE_GUEST_REVIEW_MESSAGE });
      }
      console.error('POST /api/reviews error:', error);
      return res.status(500).json({ success: false, error: error.message });
    }
    res.json({ success: true, review: row });
  } catch (err) {
    console.error('POST /api/reviews:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Get current user subscription by email or subscriber number
app.get('/api/user/current', async (req, res) => {
  try {
    const { email, subscriberNumber } = req.query;
    const normalizedEmail =
      email && String(email).trim() ? String(email).trim().toLowerCase() : '';
    const normalizedSubscriberNumber =
      subscriberNumber && String(subscriberNumber).trim()
        ? String(subscriberNumber).trim()
        : '';

    console.log('[user/current] incoming lookup', {
      hasEmail: !!normalizedEmail,
      emailPreview: normalizedEmail ? normalizedEmail.slice(0, 3) : null,
      hasSubscriberNumber: !!normalizedSubscriberNumber,
      subscriberNumberPreview: normalizedSubscriberNumber
        ? `${normalizedSubscriberNumber.slice(0, 2)}***`
        : null,
    });

    if (!normalizedEmail && !normalizedSubscriberNumber) {
      console.warn('[user/current] rejected: missing email and subscriberNumber');
      return res.status(400).json({ 
        success: false, 
        error: 'Email or subscriber number is required' 
      });
    }

    let query = supabase
      .from('subscriptions')
      .select('*')
      .eq('status', 'verified'); // Only return verified subscriptions
    
    if (normalizedSubscriberNumber) {
      query = query.eq('subscriber_number', normalizedSubscriberNumber);
      console.log('[user/current] querying by subscriber_number');
    } else {
      query = query.eq('email', normalizedEmail);
      console.log('[user/current] querying by email');
    }
    
    const { data: subscription, error } = await query.maybeSingle();

    if (error) {
      console.warn('[user/current] query error', {
        errorCode: error?.code || null,
        errorMessage: error?.message || null,
        lookedUpBy: normalizedSubscriberNumber ? 'subscriber_number' : 'email',
      });
      return res.status(500).json({
        success: false,
        error: error.message || 'Query error',
      });
    }

    if (!subscription) {
      console.log('[user/current] not found', {
        lookedUpBy: normalizedSubscriberNumber ? 'subscriber_number' : 'email',
      });
      return res.status(404).json({
        success: false,
        error: 'User not found',
      });
    }

    console.log('[user/current] success', {
      subscriptionId: subscription?.id || null,
      subscriptionType: subscription?.subscription_type || null,
      status: subscription?.status || null,
    });

    res.json({
      success: true,
      subscription: sanitizeSubscriptionForClient(subscription),
    });

  } catch (error) {
    console.error('[user/current] unexpected error', {
      message: error?.message || String(error),
      stack: error?.stack || null,
    });
    res.status(500).json({ 
      success: false, 
      error: error.message 
    });
  }
});

// ==================== LISTINGS ENDPOINTS ====================

// ===== Smart feed ranking algorithm =====
//
// Goal:
//   Order ads/posts in the TikTok-style feed by:
//     final_score = match_score(0..1) × exposure_multiplier
//
// Match score is a per-user score derived from the items the user showed
// "high interest" in (favorites for listings, likes for posts, plus highly
// viewed/shared items). Exposure multiplier is the publisher-controlled
// reach knob saved on each ad.
//
// Notes that match the product spec:
//  - Listings (properties): users CAN'T like; saving to favorites (ad_likes)
//    counts as the strong positive signal.
//  - Posts: users CAN like (post_likes) but CAN'T favorite. Likes count as
//    the strong positive signal for posts.
//  - Private (regular-user) posts can't receive likes, so they don't drive
//    preference.
//  - Items with view_count / share_count / post_like_count above a threshold
//    are also treated as engaged interactions.
//  - Optional `feed_intent` ('properties' | 'entertainment') biases ranking
//    toward listings or posts.
//
// Public API used elsewhere in this file:
//   - buildUserPreferenceProfile(rows)                  -> profile
//   - scoreAdMatch(ad, profile)                         -> 0..1
//   - EXPOSURE_MULTIPLIER                               -> { low, medium, high }
//   - sortListingsByFeedAlgorithm(rows, userId, supa,
//                                 { intent } )         -> rows sorted

const EXPOSURE_MULTIPLIER = { low: 0.5, medium: 1, high: 1.5 };

/** Active הקפצה: boost_expires_at is still in the future. */
function boostExpiryMs(row) {
  const raw = row?.boost_expires_at;
  if (raw == null || raw === '') return 0;
  const t = new Date(raw).getTime();
  return Number.isFinite(t) ? t : 0;
}

/**
 * הקפצה puts the listing at the head of the flow for its remaining window.
 * Newest boost first. Everything else keeps the order it already had.
 */
function pinActiveBoostsFirst(rows, nowMs = Date.now()) {
  if (!Array.isArray(rows) || rows.length < 2) return rows;
  const boosted = [];
  const rest = [];
  for (const row of rows) {
    if (boostExpiryMs(row) > nowMs) boosted.push(row);
    else rest.push(row);
  }
  if (boosted.length === 0) return rows;
  if (boosted.length > 1) boosted.sort((a, b) => boostExpiryMs(b) - boostExpiryMs(a));
  return boosted.concat(rest);
}

const FRESH_LISTING_WINDOW_MS = 24 * 60 * 60 * 1000;
const FRESH_LISTING_MAX = 5;

/**
 * A new post opens at the head of the flow, newest first. Only the newest
 * FRESH_LISTING_MAX uploads of the last 24 hours are moved, so on a busy day
 * the ranking still decides the rest. Run before pinActiveBoostsFirst: an
 * active boost stays above new posts.
 */
function pinFreshListingsFirst(rows, nowMs = Date.now()) {
  if (!Array.isArray(rows) || rows.length < 2) return rows;
  const createdMs = (row) => new Date(row?.created_at || 0).getTime() || 0;
  const fresh = rows
    .filter((row) => createdMs(row) > nowMs - FRESH_LISTING_WINDOW_MS)
    .sort((a, b) => createdMs(b) - createdMs(a))
    .slice(0, FRESH_LISTING_MAX);
  if (fresh.length === 0) return rows;
  const pinned = new Set(fresh);
  return fresh.concat(rows.filter((row) => !pinned.has(row)));
}

// Threshold for considering an item "engaged with" via passive signals.
const FEED_ENGAGEMENT_THRESHOLDS = {
  minViewCount: 8,    // listing view counts are tracked via /listings/:id/view
  minShareCount: 1,
  minPostLikeCount: 5,
};

const median = (arr) => {
  if (!arr || arr.length === 0) return null;
  const s = [...arr].sort((a, b) => Number(a) - Number(b));
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? Number(s[mid]) : (Number(s[mid - 1]) + Number(s[mid])) / 2;
};

const freq = (arr) => {
  const m = {};
  (arr || []).forEach((x) => {
    if (x == null || x === '') return;
    m[x] = (m[x] || 0) + 1;
  });
  return Object.entries(m)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => ({ value: k, count: v }));
};

const tokenizeAddress = (addr) => {
  if (!addr) return [];
  return String(addr)
    .split(/\s+|,|;/)
    .map((w) => w.trim().replace(/[^\w\u0590-\u05FF]/g, '').toLowerCase())
    .filter((w) => w.length >= 2);
};

// Build a preference profile from "engaged" ad rows.
// rows must include: price, category, purpose, rooms, area, address, feed_post
function buildUserPreferenceProfile(rows) {
  if (!rows || rows.length === 0) return null;
  const prices = [];
  const categories = [];
  const purposes = [];
  const roomsArr = [];
  const areas = [];
  const locationWords = new Set();
  let postCount = 0;
  let listingCount = 0;

  for (const r of rows) {
    if (r == null) continue;
    const p = r.price != null ? Number(r.price) : null;
    if (Number.isFinite(p)) prices.push(p);
    if (r.category != null) categories.push(r.category);
    if (r.purpose != null && String(r.purpose).trim()) purposes.push(r.purpose);
    if (r.rooms != null && Number.isFinite(Number(r.rooms))) roomsArr.push(Number(r.rooms));
    if (r.area != null && Number.isFinite(Number(r.area))) areas.push(Number(r.area));
    tokenizeAddress(r.address).forEach((w) => locationWords.add(w));
    if (r.feed_post === true || r.description === 'פוסט') postCount += 1;
    else listingCount += 1;
  }

  return {
    priceMin: prices.length ? Math.min(...prices) : null,
    priceMax: prices.length ? Math.max(...prices) : null,
    priceMedian: median(prices),
    categoryFreq: freq(categories),
    purposeFreq: freq(purposes),
    roomsMedian: median(roomsArr),
    areaMedian: median(areas),
    locationWords,
    sampleSize: rows.length,
    postCount,
    listingCount,
  };
}

// Score how well a single ad matches the user's preference profile.
// Returns a number in [0, 1].
function scoreAdMatch(ad, pref) {
  if (!pref || pref.sampleSize === 0) return 0.5;

  const partials = []; // { score, weight }

  const adPrice = ad.price != null ? Number(ad.price) : null;
  if (pref.priceMedian != null && Number.isFinite(adPrice)) {
    const span = Math.max((pref.priceMax || pref.priceMedian) - (pref.priceMin || pref.priceMedian), 1);
    const dist = Math.min(Math.abs(adPrice - pref.priceMedian) / span, 1);
    partials.push({ score: 1 - dist, weight: 0.30 });
  }

  if (pref.categoryFreq.length > 0 && ad.category != null) {
    const top = pref.categoryFreq[0].value;
    const inSet = pref.categoryFreq.some((c) => Number(c.value) === Number(ad.category));
    const score = Number(ad.category) === Number(top) ? 1 : inSet ? 0.5 : 0.1;
    partials.push({ score, weight: 0.20 });
  }

  if (pref.purposeFreq.length > 0 && ad.purpose) {
    const top = String(pref.purposeFreq[0].value).toLowerCase();
    const inSet = pref.purposeFreq.some(
      (p) => String(p.value).toLowerCase() === String(ad.purpose).toLowerCase(),
    );
    const score = String(ad.purpose).toLowerCase() === top ? 1 : inSet ? 0.5 : 0.1;
    partials.push({ score, weight: 0.15 });
  }

  if (pref.locationWords.size > 0 && ad.address) {
    const adWords = tokenizeAddress(ad.address);
    if (adWords.length > 0) {
      const overlap = adWords.filter((w) => pref.locationWords.has(w)).length;
      const score = Math.min(1, overlap / adWords.length + 0.2);
      partials.push({ score, weight: 0.20 });
    }
  }

  if (pref.roomsMedian != null && ad.rooms != null) {
    const diff = Math.abs(Number(ad.rooms) - pref.roomsMedian);
    partials.push({ score: Math.max(0, 1 - diff / 4), weight: 0.10 });
  }

  if (pref.areaMedian != null && ad.area != null) {
    const range = Math.max(pref.areaMedian * 0.5, 1);
    const diff = Math.min(Math.abs(Number(ad.area) - pref.areaMedian) / range, 1);
    partials.push({ score: 1 - diff, weight: 0.05 });
  }

  if (partials.length === 0) return 0.5;
  const totalWeight = partials.reduce((s, p) => s + p.weight, 0);
  const weighted = partials.reduce((s, p) => s + p.score * p.weight, 0);
  return Math.max(0, Math.min(1, weighted / totalWeight));
}

// Detect intent based on engaged signals. If user mostly favorites listings -> 'properties'.
// If user mostly likes posts -> 'entertainment'. Returns null if not enough signal.
function detectFeedIntent(profile) {
  if (!profile || profile.sampleSize === 0) return null;
  const { postCount, listingCount } = profile;
  if (postCount + listingCount < 3) return null;
  if (postCount > listingCount * 1.5) return 'entertainment';
  if (listingCount > postCount * 1.5) return 'properties';
  return null;
}

function intentBias(row, intent) {
  if (!intent) return 1;
  const isPost = row.feed_post === true || row.description === 'פוסט';
  if (intent === 'properties') return isPost ? 0.7 : 1.1;
  if (intent === 'entertainment') return isPost ? 1.1 : 0.7;
  return 1;
}

// Smart feed sort.
// `options.intent` can be 'properties' | 'entertainment' | null (auto-detected).
async function sortListingsByFeedAlgorithm(adsRows, userIdParam, supabaseClient, options = {}) {
  if (!adsRows || adsRows.length === 0) return adsRows;

  // Without a user we can only rank by exposure.
  if (!userIdParam) {
    const ranked = adsRows.map((row) => {
      const lvl = (row.exposure_level || 'medium').toLowerCase();
      const mult = EXPOSURE_MULTIPLIER[lvl] ?? 1;
      return { row, finalScore: mult };
    });
    ranked.sort((a, b) => b.finalScore - a.finalScore);
    return ranked.map((x) => x.row);
  }

  // Collect "engaged" ad ids: favorites (ad_likes) + post likes (post_likes).
  let favoriteAdIds = [];
  try {
    const { data } = await supabaseClient
      .from('ad_likes')
      .select('ad_id')
      .eq('user_id', userIdParam);
    favoriteAdIds = (data || []).map((r) => r.ad_id).filter(Boolean);
  } catch (_) {
    favoriteAdIds = [];
  }

  let likedPostAdIds = [];
  try {
    const { data } = await supabaseClient
      .from('post_likes')
      .select('ad_id')
      .eq('user_id', userIdParam);
    likedPostAdIds = (data || []).map((r) => r.ad_id).filter(Boolean);
  } catch (_) {
    likedPostAdIds = [];
  }

  const directEngagedIds = [...new Set([...favoriteAdIds, ...likedPostAdIds])];

  // Add highly engaged items (passive signals) within the current candidate set.
  const passiveEngagedIds = adsRows
    .filter((row) => {
      const views = Number(row.view_count || 0);
      const shares = Number(row.share_count || 0);
      const postLikes = Number(row.post_like_count || 0);
      return (
        views >= FEED_ENGAGEMENT_THRESHOLDS.minViewCount ||
        shares >= FEED_ENGAGEMENT_THRESHOLDS.minShareCount ||
        postLikes >= FEED_ENGAGEMENT_THRESHOLDS.minPostLikeCount
      );
    })
    .map((row) => row.id);

  const engagedIdSet = new Set([...directEngagedIds, ...passiveEngagedIds]);

  // No signal at all -> rank by exposure only (per spec).
  if (engagedIdSet.size === 0) {
    const ranked = adsRows.map((row) => {
      const lvl = (row.exposure_level || 'medium').toLowerCase();
      const mult = EXPOSURE_MULTIPLIER[lvl] ?? 1;
      return { row, finalScore: mult };
    });
    ranked.sort((a, b) => b.finalScore - a.finalScore);
    return ranked.map((x) => x.row);
  }

  // Fetch the engaged rows (need price/category/purpose/rooms/area/address/feed_post).
  let engagedRows = [];
  try {
    const ids = Array.from(engagedIdSet);
    const { data } = await supabaseClient
      .from('ads')
      .select('id, price, category, purpose, rooms, area, address, feed_post, description')
      .in('id', ids);
    engagedRows = data || [];
  } catch (_) {
    engagedRows = adsRows.filter((row) => engagedIdSet.has(row.id));
  }

  const profile = buildUserPreferenceProfile(engagedRows);
  const intent = options.intent || detectFeedIntent(profile);

  const ranked = adsRows.map((row) => {
    const matchScore = scoreAdMatch(row, profile);
    const lvl = (row.exposure_level || 'medium').toLowerCase();
    const mult = EXPOSURE_MULTIPLIER[lvl] ?? 1;
    const bias = intentBias(row, intent);
    const finalScore = matchScore * mult * bias;
    return { row, finalScore };
  });
  ranked.sort((a, b) => b.finalScore - a.finalScore);
  return ranked.map((x) => x.row);
}

// Backwards-compatible alias used elsewhere in this file.
function buildPreferenceFromLikedAds(rows) {
  return buildUserPreferenceProfile(rows);
}

// GET /api/listings - optional: category, subscription_type, has_video, condition, search_purpose, feed_post, hospitality_nature, land_in_mortgage, permit
// Optional query: user_id - if provided, each listing gets liked: true/false and feed is sorted by smart algorithm (preferences from likes + exposure level).
// Media (images/video) are stored in bucket user-photo-video; URLs are in ads row.
app.get('/api/listings', async (req, res) => {
  try {
    const status = req.query.status || 'published';
    const category = req.query.category ? parseInt(req.query.category, 10) : null;
    const subscriptionTypeParam = typeof req.query.subscription_type === 'string' ? req.query.subscription_type.trim() : null;
    const hasVideo = req.query.has_video === 'true' || req.query.has_video === true;
    const conditionParam =
      typeof req.query.condition === 'string' ? req.query.condition.trim().toLowerCase() : '';
    const allowedListingConditions = new Set(['new', 'renovated', 'old']);
    const applyConditionFilter = (q) => {
      if (!allowedListingConditions.has(conditionParam)) return q;
      if (conditionParam === 'new') return q.in('condition', ['new', 'חדש']);
      if (conditionParam === 'renovated') return q.in('condition', ['renovated', 'משופץ']);
      if (conditionParam === 'old') return q.in('condition', ['old', 'ישן']);
      return q;
    };
    const subscriptionIdParam = typeof req.query.subscription_id === 'string' ? req.query.subscription_id.trim() : null;
    const userIdParam = typeof req.query.user_id === 'string' ? req.query.user_id.trim() : null;
    // 'properties' | 'entertainment' (caller-controlled). When omitted the algorithm tries to detect intent.
    const feedIntentParam = typeof req.query.feed_intent === 'string'
      ? req.query.feed_intent.trim().toLowerCase()
      : '';
    const feedIntent = ['properties', 'entertainment'].includes(feedIntentParam)
      ? feedIntentParam
      : null;
    // שותפים (category 3) feed: filter by roommate search intent or graphic posts
    const searchPurposeParam =
      typeof req.query.search_purpose === 'string' ? req.query.search_purpose.trim().toLowerCase() : '';
    const allowedSearchPurposes = new Set(['enter', 'bring_in', 'partner']);
    const feedPostOnly =
      req.query.feed_post === 'true' || req.query.feed_post === true;
    const applySearchPurposeAndFeedPost = (q) => {
      let out = q;
      if (searchPurposeParam && allowedSearchPurposes.has(searchPurposeParam)) {
        out = out.eq('search_purpose', searchPurposeParam);
      }
      if (feedPostOnly) {
        // Match feed posts like `isPostListingRow` / client `isFeedPost` — not only description = 'פוסט'
        out = out.or(
          'feed_post.eq.true,description.eq.פוסט,description.eq.post,property_type.ilike.*post*',
        );
      }
      return out;
    };
    // BnB (category 5): אופי האירוח — must match HospitalityNature / ads.hospitality_nature
    const hospitalityNatureParam =
      typeof req.query.hospitality_nature === 'string'
        ? req.query.hospitality_nature.trim()
        : '';
    const allowedHospitalityNatures = new Set([
      'landscapes',
      'on_the_beach',
      'with_pool',
      'nature',
      'experiences',
      'special',
      'rural',
      'desert',
      'urban',
    ]);
    const applyHospitalityNature = (q) => {
      if (!hospitalityNatureParam || !allowedHospitalityNatures.has(hospitalityNatureParam)) {
        return q;
      }
      return q.eq('hospitality_nature', hospitalityNatureParam);
    };
    // קרקעות (category 7) sidebar: מושב / היתר — match ads.land_in_mortgage / ads.permit (canonical codes: yes, there_is, …)
    const landInMortgageParam =
      typeof req.query.land_in_mortgage === 'string'
        ? req.query.land_in_mortgage.trim()
        : '';
    const permitParam =
      typeof req.query.permit === 'string' ? req.query.permit.trim() : '';
    const planApprovalParam =
      typeof req.query.plan_approval === 'string'
        ? req.query.plan_approval.trim()
        : '';
    const applyLandSidebar = (q) => {
      let out = q;
      if (landInMortgageParam) {
        if (landInMortgageParam === 'yes') {
          // Canonical code + legacy Hebrew from older clients
          out = out.or('land_in_mortgage.eq.yes,land_in_mortgage.eq.כן');
        } else {
          out = out.eq('land_in_mortgage', landInMortgageParam);
        }
      }
      if (permitParam) {
        if (permitParam === 'there_is') {
          out = out.or('permit.eq.there_is,permit.eq.יש');
        } else {
          out = out.eq('permit', permitParam);
        }
      }
      if (planApprovalParam) {
        // תב״ע: "there_is" means a plan exists — match there_is/approved (happy) + legacy Hebrew.
        if (planApprovalParam === 'there_is') {
          out = out.or(
            'plan_approval.eq.there_is,plan_approval.eq.happy,plan_approval.eq.יש,plan_approval.eq.מאושרת',
          );
        } else {
          out = out.eq('plan_approval', planApprovalParam);
        }
      }
      return out;
    };
    // "עדכון נכסים חדשים": ads matching this broker's saved alert criteria (favorites-style list).
    const alertMatchesFor =
      typeof req.query.alert_matches_for === 'string' ? req.query.alert_matches_for.trim() : '';
    const favoritesOnly =
      req.query.favorites_only === 'true' ||
      req.query.favorites_only === true ||
      req.query.liked_only === 'true' ||
      !!alertMatchesFor;

    let favoriteAdIds = null;
    if (alertMatchesFor) {
      try {
        favoriteAdIds = await findMatchingAdIds(supabase, alertMatchesFor);
      } catch (e) {
        console.warn('property alert matches:', e.message);
        favoriteAdIds = [];
      }
      if (favoriteAdIds.length === 0) {
        return res.json({ success: true, listings: [] });
      }
    } else if (favoritesOnly) {
      if (!userIdParam) {
        return res.status(400).json({
          success: false,
          error: 'user_id is required when favorites_only=true',
        });
      }
      try {
        const { data: likeRows, error: likeErr } = await supabase
          .from('ad_likes')
          .select('ad_id')
          .eq('user_id', userIdParam);
        if (likeErr) {
          console.warn('ad_likes query (favorites):', likeErr.message);
        }
        let postRows = [];
        try {
          const { data, error: postErr } = await supabase
            .from('post_likes')
            .select('ad_id')
            .eq('user_id', userIdParam);
          if (postErr) {
            console.warn('post_likes query (favorites):', postErr.message);
          } else {
            postRows = data || [];
          }
        } catch (e) {
          console.warn('post_likes favorites:', e.message);
        }
        favoriteAdIds = [...new Set([...(likeRows || []), ...postRows].map((r) => r.ad_id).filter(Boolean))];
      } catch (e) {
        console.warn('ad_likes favorites:', e.message);
        favoriteAdIds = [];
      }
      if (!favoriteAdIds || favoriteAdIds.length === 0) {
        return res.json({ success: true, listings: [] });
      }
    }

    const allowedSubscriptionTypes = ['user', 'broker', 'company', 'business', 'professional', 'project_marketer'];
    const subscriptionTypes = subscriptionTypeParam
      ? subscriptionTypeParam.split(',').map(s => s.trim()).filter(s => allowedSubscriptionTypes.includes(s))
      : [];

    // BnB (5): public listing feed = regular users + companies (not posts).
    // שותפים (3): roommate listing ads = regular users only (not posts).
    // feed_post=פוסטים: no publisher-type gate — any account that may publish posts in-app.
    // Explicit subscription_type (e.g. נותני שירות = professional) still applies.
    // Owner view (subscription_id) keeps all of that owner's ads unfiltered by type.
    const PARTNERS_REGULAR_USER_ONLY_CATEGORY = 3;
    const BNB_CATEGORY = 5;
    const isOwnerViewEarly =
      !favoritesOnly && subscriptionIdParam != null && subscriptionIdParam.trim() !== '';
    let effectiveSubscriptionTypes = subscriptionTypes;
    // Category defaults narrow *listing ads* by publisher; feed posts stay visible
    // for every account type that may publish them in that category.
    let keepFeedPostsFromAnyPublisher = false;
    if (
      effectiveSubscriptionTypes.includes('broker') &&
      !effectiveSubscriptionTypes.includes('project_marketer')
    ) {
      effectiveSubscriptionTypes = [...effectiveSubscriptionTypes, 'project_marketer'];
    }
    if (!favoritesOnly && !isOwnerViewEarly && category != null && !isNaN(category)) {
      const feedPostsOpenPublishers =
        feedPostOnly &&
        subscriptionTypes.length === 0 &&
        (!searchPurposeParam || !allowedSearchPurposes.has(searchPurposeParam));
      if (feedPostsOpenPublishers) {
        effectiveSubscriptionTypes = [];
      } else if (category === PARTNERS_REGULAR_USER_ONLY_CATEGORY) {
        const wantsProfessionalOnly =
          subscriptionTypes.length === 1 &&
          subscriptionTypes[0] === 'professional';
        if (wantsProfessionalOnly) {
          // נותני שירות chip — professional graphic posts only.
        } else if (!wantsProfessionalOnly) {
          effectiveSubscriptionTypes = ['user'];
          keepFeedPostsFromAnyPublisher = subscriptionTypes.length === 0;
        }
      } else if (category === BNB_CATEGORY) {
        if (subscriptionTypes.length === 0) {
          effectiveSubscriptionTypes = ['user', 'company', 'business'];
          keepFeedPostsFromAnyPublisher = true;
        } else {
          const allowed = subscriptionTypes.filter(
            (t) => t === 'user' || t === 'company' || t === 'business',
          );
          effectiveSubscriptionTypes =
            allowed.length > 0 ? allowed : ['user', 'company'];
        }
      }
    }

    let query = supabase
      .from('ads')
      .select('*')
      .eq('status', status)
      .order('created_at', { ascending: false });

    if (favoriteAdIds && favoriteAdIds.length > 0) {
      query = query.in('id', favoriteAdIds);
    }

    // Favorites: optional category (from feed) narrows to that category; omit for all categories.
    if (category && !isNaN(category)) {
      query = query.eq('category', category);
    }
    // Other feed-only filters never apply to favorites_only (avoid hiding cross-category likes).
    if (!favoritesOnly) {
      if (effectiveSubscriptionTypes.length > 0 && keepFeedPostsFromAnyPublisher) {
        query = query.or(
          `subscription_type.in.(${effectiveSubscriptionTypes.join(',')}),feed_post.eq.true,description.eq.פוסט,description.eq.post,property_type.ilike.*post*`,
        );
      } else if (effectiveSubscriptionTypes.length === 1) {
        query = query.eq('subscription_type', effectiveSubscriptionTypes[0]);
      } else if (effectiveSubscriptionTypes.length > 1) {
        query = query.in('subscription_type', effectiveSubscriptionTypes);
      }
      if (hasVideo) {
        query = query.not('video_url', 'is', null);
      }
      query = applyConditionFilter(query);
      query = applySearchPurposeAndFeedPost(query);
      query = applyHospitalityNature(query);
      query = applyLandSidebar(query);
    }
    // subscription_id param = "owner view" (Edit/Publish Ad): show that owner's ads including frozen
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const validSubscriptionId = subscriptionIdParam && uuidRegex.test(subscriptionIdParam) ? subscriptionIdParam : null;
    const isOwnerView =
      !favoritesOnly && subscriptionIdParam != null && subscriptionIdParam.trim() !== '';
    if (isOwnerView) {
      if (validSubscriptionId) {
        query = query.eq('subscription_id', validSubscriptionId);
      } else {
        query = query.eq('owner_id', subscriptionIdParam.trim());
      }
      // Owner view: do not filter by is_frozen so frozen ads still appear in "my listings"
    } else {
      // Public feed: exclude frozen ads
      query = query.or('is_frozen.is.null,is_frozen.eq.false');
    }

    let result = await query;
    let { data: adsRows, error } = result;

    // If column doesn't exist or not in schema cache (is_frozen), retry without that filter
    const isFrozenColumnError = error && (
      error.code === '42703' ||
      error.code === 'PGRST204' ||
      (error.message && String(error.message).includes('is_frozen'))
    );
    if (isFrozenColumnError) {
      let fallbackQuery = supabase
        .from('ads')
        .select('*')
        .eq('status', status)
        .order('created_at', { ascending: false });
      if (favoriteAdIds && favoriteAdIds.length > 0) {
        fallbackQuery = fallbackQuery.in('id', favoriteAdIds);
      }
      if (category && !isNaN(category)) {
        fallbackQuery = fallbackQuery.eq('category', category);
      }
      if (!favoritesOnly) {
        if (effectiveSubscriptionTypes.length === 1) {
          fallbackQuery = fallbackQuery.eq('subscription_type', effectiveSubscriptionTypes[0]);
        } else if (effectiveSubscriptionTypes.length > 1) {
          fallbackQuery = fallbackQuery.in('subscription_type', effectiveSubscriptionTypes);
        }
        if (hasVideo) {
          fallbackQuery = fallbackQuery.not('video_url', 'is', null);
        }
        fallbackQuery = applyConditionFilter(fallbackQuery);
        fallbackQuery = applySearchPurposeAndFeedPost(fallbackQuery);
        fallbackQuery = applyHospitalityNature(fallbackQuery);
        fallbackQuery = applyLandSidebar(fallbackQuery);
      }
      if (isOwnerView) {
        if (validSubscriptionId) fallbackQuery = fallbackQuery.eq('subscription_id', validSubscriptionId);
        else fallbackQuery = fallbackQuery.eq('owner_id', subscriptionIdParam.trim());
      }
      result = await fallbackQuery;
      adsRows = result.data;
      error = result.error;
    }

    if (error) {
      console.error('Error fetching listings:', error);
      return res.status(500).json({
        success: false,
        error: 'Failed to fetch listings',
        details: error.message
      });
    }

    // Smart feed: when user_id provided and not owner view, sort by preference match (from liked ads) × exposure level
    if (userIdParam && !isOwnerView && adsRows && adsRows.length > 0 && !favoritesOnly) {
      try {
        adsRows = await sortListingsByFeedAlgorithm(adsRows, userIdParam, supabase, {
          intent: feedIntent,
        });
      } catch (err) {
        console.warn('Feed algorithm sort failed, using default order:', err.message);
      }
    }

    // הקפצה wins over new posts, created_at and the preference sort: an active boost is the head of the flow.
    if (!isOwnerView && !favoritesOnly && adsRows && adsRows.length > 1) {
      adsRows = pinFreshListingsFirst(adsRows);
      adsRows = pinActiveBoostsFirst(adsRows);
    }

    // Optionally get liked ad ids for this user (view_count/like_count are on row; ensure they exist)
    let likedAdIds = new Set();
    let likedPostIds = new Set();
    if (favoritesOnly && adsRows && adsRows.length > 0) {
      adsRows.forEach((r) => {
        if (!r?.id) return;
        if (isPostListingRow(r)) likedPostIds.add(r.id);
        else likedAdIds.add(r.id);
      });
    } else if (userIdParam && adsRows && adsRows.length > 0) {
      try {
        const adIds = adsRows.map(r => r.id).filter(Boolean);
        const adRowById = new Map(adsRows.map(r => [r.id, r]));
        const { data: likesRows } = await supabase
          .from('ad_likes')
          .select('ad_id')
          .eq('user_id', userIdParam)
          .in('ad_id', adIds);
        if (likesRows && likesRows.length) {
          likesRows.forEach((r) => {
            if (!r.ad_id) return;
            const sourceRow = adRowById.get(r.ad_id);
            if (isPostListingRow(sourceRow)) likedPostIds.add(r.ad_id);
            else likedAdIds.add(r.ad_id);
          });
        }
      } catch (_) { /* ad_likes table may not exist yet */ }
      try {
        const adIds = adsRows.map(r => r.id).filter(Boolean);
        const { data: postRows } = await supabase
          .from('post_likes')
          .select('ad_id')
          .eq('user_id', userIdParam)
          .in('ad_id', adIds);
        if (postRows && postRows.length) {
          postRows.forEach(r => { if (r.ad_id) likedPostIds.add(r.ad_id); });
        }
      } catch (_) { /* post_likes table may not exist yet */ }
    }

    // Fetch creator (uploader) info from subscriptions for profile/chat display name
    const creatorBySubId = {};
    const fromSubscriptionId = [...new Set((adsRows || []).map(r => r.subscription_id).filter(Boolean))];
    const fromOwnerId = [...new Set((adsRows || []).map(r => r.owner_id).filter(Boolean).filter(id => uuidRegex.test(String(id))))];
    const subIds = [...new Set([...fromSubscriptionId, ...fromOwnerId])];
    if (subIds.length > 0) {
      try {
        const { data: subs } = await querySubscriptionsSelect(q =>
          q.in('id', subIds),
        );
        if (subs && subs.length) {
          subs.forEach(s => {
            // Display name by registration type (subscriptions has no agent_name column; broker agent is in "name")
            let displayName = subscriptionDisplayNameFromRow(s);
            const type = (s.subscription_type || '').toLowerCase();
            let creatorSpecialties = null;
            if (s.specializations != null) {
              if (Array.isArray(s.specializations)) creatorSpecialties = s.specializations;
              else if (typeof s.specializations === 'string') {
                try {
                  const parsed = JSON.parse(s.specializations);
                  creatorSpecialties = Array.isArray(parsed) ? parsed : s.specializations.split(',').map(x => x.trim()).filter(Boolean);
                } catch (_) {
                  creatorSpecialties = s.specializations.split(',').map(x => x.trim()).filter(Boolean);
                }
              }
            }
            let creatorActivityRegions = null;
            if (s.activity_regions != null) {
              if (Array.isArray(s.activity_regions)) creatorActivityRegions = s.activity_regions;
              else if (typeof s.activity_regions === 'string') {
                try {
                  const parsed = JSON.parse(s.activity_regions);
                  creatorActivityRegions = Array.isArray(parsed) ? parsed : s.activity_regions.split(',').map(x => x.trim()).filter(Boolean);
                } catch (_) {
                  creatorActivityRegions = s.activity_regions.split(',').map(x => x.trim()).filter(Boolean);
                }
              }
            }
            let creatorTypes = null;
            if (s.types != null) {
              if (Array.isArray(s.types)) creatorTypes = s.types;
              else if (typeof s.types === 'string') {
                try {
                  const parsed = JSON.parse(s.types);
                  creatorTypes = Array.isArray(parsed) ? parsed : s.types.split(',').map(x => x.trim()).filter(Boolean);
                } catch (_) {
                  creatorTypes = s.types.split(',').map(x => x.trim()).filter(Boolean);
                }
              }
            }
            creatorBySubId[s.id] = {
              creator_email: s.email || null,
              creator_name: displayName || null,
              creator_subscriber_number:
                s.subscriber_number != null && String(s.subscriber_number).trim() !== ''
                  ? String(s.subscriber_number).trim()
                  : null,
              creator_business_name:
                s.business_name != null && String(s.business_name).trim() !== ''
                  ? String(s.business_name).trim()
                  : null,
              creator_profile_image_url: subscriptionAvatarUrlFromRow(s),
              creator_subscription_type:
                s.subscription_type != null && String(s.subscription_type).trim() !== ''
                  ? String(s.subscription_type).trim()
                  : null,
              creator_specialties: creatorSpecialties || null,
              creator_activity_regions: creatorActivityRegions || null,
              creator_types: creatorTypes || null,
              creator_bio: (s.description && String(s.description).trim()) ? String(s.description).trim() : null,
              creator_business_address:
                s.business_address && String(s.business_address).trim()
                  ? String(s.business_address).trim()
                  : null,
            };
          });
        }
      } catch (_) {
        try {
          const { data: subs } = await supabase
            .from('subscriptions')
            .select('id, email, name, contact_person_name, subscription_type')
            .in('id', subIds);
          if (subs && subs.length) {
            subs.forEach(s => {
              const name = s.name || s.contact_person_name || null;
              creatorBySubId[s.id] = {
                creator_email: s.email || null,
                creator_name: name || null,
                creator_subscription_type:
                  s.subscription_type != null && String(s.subscription_type).trim() !== ''
                    ? String(s.subscription_type).trim()
                    : null,
              };
            });
          }
        } catch (_) { /* ignore */ }
      }
      // Regular users (e.g. user-xxx) are not in subscriptions; use chat_participants for creator name/pic
      const missingSubIds = subIds.filter((id) => !creatorBySubId[id]);
      if (missingSubIds.length > 0) {
        try {
          const { data: participantRows } = await supabase
            .from('chat_participants')
            .select('user_id, display_name, profile_picture_url')
            .in('user_id', missingSubIds);
          const byUser = {};
          (participantRows || []).forEach((p) => {
            if (p.user_id && !byUser[p.user_id] && (p.display_name || p.profile_picture_url)) {
              byUser[p.user_id] = {
                creator_email: null,
                creator_name: p.display_name || null,
                creator_profile_image_url: p.profile_picture_url || null,
              };
            }
          });
          Object.assign(creatorBySubId, byUser);
        } catch (_) { /* ignore */ }
      }
    }

    /** Per-ad profile reviews (listing_id set on profile_reviews). Omit if column/table unavailable. */
    const reviewCountByListingId = {};
    try {
      const listingIdsForReviews = [...new Set((adsRows || []).map((r) => r.id).filter(Boolean))];
      if (listingIdsForReviews.length > 0) {
        const { data: rcRows, error: rcErr } = await supabase
          .from('profile_reviews')
          .select('listing_id')
          .in('listing_id', listingIdsForReviews)
          .not('listing_id', 'is', null);
        if (!rcErr && rcRows && rcRows.length > 0) {
          rcRows.forEach((r) => {
            const lid = r.listing_id != null ? String(r.listing_id) : '';
            if (!lid) return;
            reviewCountByListingId[lid] = (reviewCountByListingId[lid] || 0) + 1;
          });
        }
      }
    } catch (_) {
      /* missing listing_id column or profile_reviews */
    }

    // Shape for frontend: add listing_images, listing_videos, view_count, like_count, liked, creator_*
    const listings = (adsRows || []).map((row) => {
      const isPostRow = isPostListingRow(row);
      const creator = (row.subscription_id && creatorBySubId[row.subscription_id])
        ? creatorBySubId[row.subscription_id]
        : (row.owner_id && creatorBySubId[row.owner_id])
          ? creatorBySubId[row.owner_id]
          : {};
      // Prefer creator saved on the ad at upload time (real uploader details)
      const listing_images = [];
      if (row.main_image_url) {
        listing_images.push({ image_url: row.main_image_url, image_type: 'main' });
      }
      const additional = Array.isArray(row.additional_image_urls) ? row.additional_image_urls : [];
      additional.forEach((url) => {
        if (url) listing_images.push({ image_url: url, image_type: 'additional' });
      });
      const videoFields = muxVideo.shapeListingVideoFields(row);
      const listing_videos = videoFields.listing_videos;
      const lidStr = row.id != null ? String(row.id) : '';
      return {
        ...row,
        video_playback_url: videoFields.video_playback_url,
        review_count: lidStr ? (reviewCountByListingId[lidStr] ?? 0) : 0,
        view_count: row.view_count != null ? Number(row.view_count) : 0,
        like_count: row.like_count != null ? Number(row.like_count) : 0,
        post_like_count:
          row.post_like_count != null
            ? Number(row.post_like_count)
            : (row.like_count != null ? Number(row.like_count) : 0),
        liked: userIdParam
          ? (isPostRow ? likedPostIds.has(row.id) : likedAdIds.has(row.id))
          : undefined,
        listing_images,
        listing_videos,
        is_frozen: row.is_frozen === true || row.is_frozen === 't',
        creator_name: row.creator_name ?? creator.creator_name ?? null,
        creator_subscriber_number: creator.creator_subscriber_number ?? null,
        creator_business_name: creator.creator_business_name ?? null,
        creator_email: row.creator_email ?? creator.creator_email ?? null,
        creator_profile_image_url: row.profile_image_url ?? creator.creator_profile_image_url ?? null,
        creator_subscription_type: creator.creator_subscription_type ?? null,
        subscription_type:
          creator.creator_subscription_type ??
          row.subscription_type ??
          row.created_by_subscription_type ??
          null,
        creator_specialties: creator.creator_specialties || null,
        creator_activity_regions: creator.creator_activity_regions || null,
        creator_types: creator.creator_types || null,
        creator_bio: creator.creator_bio || null,
        creator_business_address: creator.creator_business_address || null
      };
    });

    res.json({
      success: true,
      listings
    });
  } catch (error) {
    console.error('Error in GET /api/listings:', error);
    const isNetworkError =
      error.message === 'fetch failed' ||
      (error.cause && typeof error.cause.message === 'string') ||
      (error.message && String(error.message).includes('fetch failed')) ||
      (error.code && ['UND_ERR_CONNECT_TIMEOUT', 'ECONNREFUSED', 'ETIMEDOUT'].includes(error.code));
    if (isNetworkError) {
      // Return empty listings so the app can load instead of showing a hard error
      console.warn('Supabase unreachable; returning empty listings.');
      return res.status(200).json({
        success: true,
        listings: [],
        offline: true,
        message: 'Could not reach database. Showing empty feed.'
      });
    }
    const message = error.message || 'Failed to fetch listings';
    res.status(500).json({
      success: false,
      error: message,
      details: error.cause?.message || error.message
    });
  }
});

// ==================== STORIES (separate from ads) ====================

function subscriptionDisplayNameForStory(sub) {
  return subscriptionDisplayNameFromRow(sub) || 'משתמש';
}

function storyHasVideoUrl(u) {
  return u != null && String(u).trim().length > 0;
}

function storyMediaTypeFromUrl(url) {
  const s = String(url || '').trim().toLowerCase();
  if (!s) return 'image';
  if (/\.(mp4|webm|mov|m4v|mkv)(\?|#|$)/i.test(s)) return 'video';
  if (/\/videos?\//i.test(s)) return 'video';
  return 'image';
}

const SUBSCRIPTION_SELECT_STORY =
  'id, email, name, contact_person_name, subscription_type, business_name, broker_office_name, profile_picture_url, company_logo_url, video_url, video_hls_url, video_status, status, updated_at';

// GET /api/stories/feed — strip: profile intro + explicit story slides (all ≤24h).
// TikTok feed posts (ads.feed_post) are never mirrored here.
app.get('/api/stories/feed', async (req, res) => {
  try {
    const limit = Math.min(
      80,
      Math.max(1, parseInt(String(req.query.limit || '80'), 10) || 80),
    );

    // Drop expired rows so they are removed, not only hidden.
    await purgeExpiredStories();

    const storyCutoff = storyActiveCutoffIso();
    const storiesBySubId = new Map();
    try {
      let storyRows = null;
      let storyErr = null;
      ({ data: storyRows, error: storyErr } = await supabase
        .from('stories')
        .select(
          'id, subscription_id, media_url, media_hls_url, video_status, created_at, general_details',
        )
        .gte('created_at', storyCutoff)
      .order('created_at', { ascending: false })
        .limit(2000));
      if (storyErr && /general_details/i.test(String(storyErr.message || ''))) {
        ({ data: storyRows, error: storyErr } = await supabase
          .from('stories')
          .select(
            'id, subscription_id, media_url, media_hls_url, video_status, created_at',
          )
          .gte('created_at', storyCutoff)
        .order('created_at', { ascending: false })
          .limit(2000));
      }
      if (!storyErr && storyRows) {
        for (const row of storyRows) {
      const sid = row.subscription_id;
          const url = row.media_url && String(row.media_url).trim();
          if (!sid || !url) continue;
          if (!storiesBySubId.has(sid)) storiesBySubId.set(sid, []);
          storiesBySubId.get(sid).push(row);
        }
      }
    } catch (_) {
      /* stories table may not exist yet */
    }

    const idsFromStorySlides = [...storiesBySubId.keys()];

    // Only load subscriptions that still have an active (≤24h) story slide.
    // Profile intro videos are included only when mirrored as a stories row
    // (created on upload) so they expire with everything else after 24h.
    const subById = new Map();
    const chunkSize = 80;
    for (let i = 0; i < idsFromStorySlides.length; i += chunkSize) {
      const chunk = idsFromStorySlides.slice(i, i + chunkSize);
      const { data: chunkSubs, error: chErr } = await supabase
        .from('subscriptions')
        .select(SUBSCRIPTION_SELECT_STORY)
        .in('id', chunk)
        .in('status', ['verified', 'active']);
      if (chErr) {
        console.warn('GET /api/stories/feed chunk story subs:', chErr.message);
        continue;
      }
      for (const s of chunkSubs || []) {
        if (s?.id && !subById.has(s.id)) subById.set(s.id, s);
      }
    }

    const rings = [];
    for (const sid of idsFromStorySlides) {
      const s = subById.get(sid);
      if (!s) continue;
      const subTypeForRing = String(s.subscription_type || '').toLowerCase();
      if (!isB2BSubscriptionType(subTypeForRing)) continue;
      const tableStoriesChrono = [...(storiesBySubId.get(s.id) || [])].sort(
        (a, b) =>
          new Date(a.created_at || 0).getTime() -
          new Date(b.created_at || 0).getTime(),
      );
      const slides = [];
      const profileVideoUrl = storyHasVideoUrl(s.video_url)
        ? String(s.video_url).trim()
        : null;

      // Profile intro first, then remaining slides oldest → newest (story viewer starts at index 0).
      if (profileVideoUrl) {
        const profileMirrorRow = tableStoriesChrono.find((row) => {
          const url = row.media_url && String(row.media_url).trim();
          return url && url === profileVideoUrl;
        });
        if (profileMirrorRow) {
          const profileMedia = muxVideo.shapeStorySlideFields(s, 'profile');
          const storyMedia = muxVideo.shapeStorySlideFields(
            profileMirrorRow,
            'story',
          );
          if (profileMedia || storyMedia) {
        slides.push({
          id: `${s.id}-profile-video`,
              ...(profileMedia || storyMedia),
          media_type: 'video',
          kind: 'profile',
          created_at: profileMirrorRow.created_at || null,
        });
      }
        }
      }

      for (const st of tableStoriesChrono) {
        const storyUrl = st.media_url && String(st.media_url).trim();
        if (!storyUrl) continue;
        if (profileVideoUrl && storyUrl === profileVideoUrl) continue;

        const storyMedia = muxVideo.shapeStorySlideFields(st, 'story');
        if (!storyMedia) continue;

        slides.push({
          id: `${s.id}-story-${st.id}`,
          ...storyMedia,
          media_type: storyMediaTypeFromUrl(storyMedia.media_url),
          kind: 'story',
          general_details: st.general_details || null,
          created_at: st.created_at || null,
        });
      }
      if (slides.length === 0) continue;

      const st = (s.subscription_type || '').toLowerCase();
      const pic =
        s.profile_picture_url ||
        (isCompanyLikeSubscriptionType(st) ? s.company_logo_url : null) ||
        null;

      let ringUpdatedAt = s.updated_at;
      const newestStoryAt =
        tableStoriesChrono[tableStoriesChrono.length - 1]?.created_at;
      if (newestStoryAt) {
        ringUpdatedAt = newestStoryAt;
      }

      rings.push({
        subscription_id: s.id,
        display_name: subscriptionDisplayNameForStory(s),
        profile_image_url: pic,
        subscription_type: st || null,
        slides,
        updated_at: ringUpdatedAt,
      });
    }

    rings.sort((a, b) => {
      const aProf = a.slides.some((sl) => sl.kind === 'profile') ? 1 : 0;
      const bProf = b.slides.some((sl) => sl.kind === 'profile') ? 1 : 0;
      if (bProf !== aProf) return bProf - aProf;
      const ta = new Date(a.updated_at || 0).getTime();
      const tb = new Date(b.updated_at || 0).getTime();
      return tb - ta;
    });

    const out = rings.slice(0, limit).map(({ updated_at, ...rest }) => rest);

    res.json({ success: true, rings: out });
  } catch (err) {
    console.error('GET /api/stories/feed:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/** Stories are B2B-only (broker / company / professional), not regular users. */
async function assertStoryPublisherEligible(subscriptionId) {
  const sid = String(subscriptionId || '').trim();
  if (!sid) {
    return { ok: false, status: 400, error: 'subscription_id is required' };
  }
  const { data: sub, error } = await supabase
    .from('subscriptions')
    .select('id, subscription_type, status')
    .eq('id', sid)
    .maybeSingle();
  if (error || !sub) {
    return { ok: false, status: 404, error: 'Subscription not found' };
  }
  if (!isB2BSubscriptionType(sub.subscription_type)) {
    return {
      ok: false,
      status: 403,
      error: 'Stories are only available for broker, company, and professional accounts',
    };
  }
  const status = String(sub.status || '').toLowerCase();
  if (status !== 'verified' && status !== 'active') {
    return {
      ok: false,
      status: 403,
      error: 'Account must be verified before publishing stories',
    };
  }
  return { ok: true, subscription: sub };
}

// POST /api/stories — body: { subscription_id, media_url, general_details? }
app.post('/api/stories', async (req, res) => {
  try {
    await purgeExpiredStories();

    const {
      subscription_id: subscriptionId,
      media_url: mediaUrl,
      general_details: generalDetails,
    } = req.body || {};
    const sid = subscriptionId && String(subscriptionId).trim();
    const url = mediaUrl && String(mediaUrl).trim();
    if (!sid || !url) {
      return res.status(400).json({
        success: false,
        error: 'subscription_id and media_url are required',
      });
    }

    if (hasOffensiveText(...publicTextsOf(generalDetails))) {
      return res.status(422).json({ success: false, error: CONTENT_BLOCKED_MESSAGE });
    }

    const lockError = await accountLock.lockErrorFor(sid);
    if (lockError) return res.status(402).json(lockError);

    const eligibility = await assertStoryPublisherEligible(sid);
    if (!eligibility.ok) {
      return res.status(eligibility.status).json({
        success: false,
        error: eligibility.error,
      });
    }

    const insertRow = { subscription_id: sid, media_url: url };
    if (generalDetails && typeof generalDetails === 'object') {
      insertRow.general_details = generalDetails;
    }

    let { data, error } = await supabase
      .from('stories')
      .insert([insertRow])
      .select()
      .single();

    // Older DBs without general_details column — retry media-only insert.
    if (
      error &&
      insertRow.general_details &&
      /general_details/i.test(String(error.message || ''))
    ) {
      delete insertRow.general_details;
      ({ data, error } = await supabase
        .from('stories')
        .insert([insertRow])
        .select()
        .single());
    }

    if (error) {
      console.error('POST /api/stories:', error);
      return res.status(500).json({ success: false, error: error.message });
    }

    if (muxVideo.isVideoUrl(url)) {
      try {
        const result = await muxVideo.startProcessing(
          supabase,
          'story',
          data.id,
          url,
        );
        if (result && result.playbackId) {
          data.mux_asset_id = result.assetId || data.mux_asset_id;
          data.mux_playback_id = result.playbackId;
          data.media_hls_url = muxVideo.hlsFromPlaybackId(result.playbackId);
          data.video_status = result.status || 'processing';
        }
      } catch (muxErr) {
        console.error('[mux] story create processing failed:', muxErr.message);
      }
    }

    res.status(201).json({ success: true, story: data });
  } catch (err) {
    console.error('POST /api/stories:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/stories/remove-by-media — drop active slides for one media URL (post edit resync)
app.post('/api/stories/remove-by-media', async (req, res) => {
  try {
    await purgeExpiredStories();

    const {
      subscription_id: subscriptionId,
      media_url: mediaUrl,
    } = req.body || {};
    const sid = subscriptionId && String(subscriptionId).trim();
    const url = mediaUrl && String(mediaUrl).trim();
    if (!sid || !url) {
      return res.status(400).json({
        success: false,
        error: 'subscription_id and media_url are required',
      });
    }

    const eligibility = await assertStoryPublisherEligible(sid);
    if (!eligibility.ok) {
      return res.status(eligibility.status).json({
        success: false,
        error: eligibility.error,
      });
    }

    const result = await deleteActiveStoriesByMediaUrl(supabase, sid, url);
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('POST /api/stories/remove-by-media:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/stories/remove-by-listing — drop active companion slides for a feed post
app.post('/api/stories/remove-by-listing', async (req, res) => {
  try {
    await purgeExpiredStories();

    const {
      subscription_id: subscriptionId,
      listing_id: listingId,
      media_url: mediaUrl,
    } = req.body || {};
    const sid = subscriptionId && String(subscriptionId).trim();
    const lid = listingId && String(listingId).trim();
    if (!sid || !lid) {
      return res.status(400).json({
        success: false,
        error: 'subscription_id and listing_id are required',
      });
    }

    const eligibility = await assertStoryPublisherEligible(sid);
    if (!eligibility.ok) {
      return res.status(eligibility.status).json({
        success: false,
        error: eligibility.error,
      });
    }

    const result = await deleteActiveStoriesByFeedListingId(
      supabase,
      sid,
      lid,
      mediaUrl,
    );
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('POST /api/stories/remove-by-listing:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/companies/directory — company subscriptions + listing counts (home "חפשו עוד")
app.get('/api/companies/directory', async (req, res) => {
  try {
    const { data: companies, error } = await supabase
      .from('subscriptions')
      .select('id, business_name, name, company_logo_url, business_address, status')
      .in('subscription_type', ['company', 'business'])
      .in('status', ['verified', 'active'])
      .order('business_name', { ascending: true });

    if (error) {
      console.error('GET /api/companies/directory:', error);
      return res.status(500).json({ success: false, error: error.message });
    }

    const list = companies || [];
    const ids = list.map((c) => c.id).filter(Boolean);
    const countBySub = {};
    if (ids.length > 0) {
      // Match CompanyProjectsScreen: published projects only (exclude feed posts).
      const { data: adRows, error: adErr } = await supabase
        .from('ads')
        .select('subscription_id, feed_post, property_type, description')
        .in('subscription_id', ids)
        .eq('status', 'published');
      if (adErr) {
        console.warn('GET /api/companies/directory ads count:', adErr.message);
      } else {
        for (const row of adRows || []) {
          const sid = row.subscription_id;
          if (!sid || isPostListingRow(row)) continue;
          countBySub[sid] = (countBySub[sid] || 0) + 1;
        }
      }
    }

    const companiesOut = list.map((c) => ({
      id: c.id,
      name: (c.business_name && String(c.business_name).trim()) || (c.name && String(c.name).trim()) || 'חברה',
      logo_url: c.company_logo_url && String(c.company_logo_url).trim() ? String(c.company_logo_url).trim() : null,
      address_hint: c.business_address && String(c.business_address).trim() ? String(c.business_address).trim() : null,
      project_count: countBySub[c.id] || 0,
    }));

    res.json({ success: true, companies: companiesOut });
  } catch (err) {
    console.error('GET /api/companies/directory:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/professionals/directory — professionals + brokers for "בעלי מקצוע בתחום הנדל״ן"
app.get('/api/professionals/directory', async (req, res) => {
  try {
    const { data: rows, error } = await supabase
      .from('subscriptions')
      .select(
        'id, email, name, contact_person_name, business_name, broker_office_name, business_address, virtual_phone, description, profile_picture_url, directory_cover_url, directory_video_crop, company_logo_url, video_url, video_hls_url, video_status, mux_playback_id, specializations, activity_regions, types, subscription_type, status, updated_at',
      )
      .in('subscription_type', ['professional', 'broker'])
      .in('status', ['verified', 'active'])
      .order('updated_at', { ascending: false });

    if (error) {
      console.error('GET /api/professionals/directory:', error);
      return res.status(500).json({ success: false, error: error.message });
    }

    const list = rows || [];
    const ids = list.map(r => r.id).filter(Boolean);
    const listingCountBySub = {};
    const ratingBySub = {};
    if (ids.length > 0) {
      const { data: adRows, error: adErr } = await supabase
        .from('ads')
        .select('subscription_id')
        .in('subscription_id', ids);
      if (adErr) {
        console.warn('GET /api/professionals/directory ads count:', adErr.message);
      } else {
        for (const row of adRows || []) {
          const sid = row.subscription_id;
          if (!sid) continue;
          listingCountBySub[sid] = (listingCountBySub[sid] || 0) + 1;
        }
      }

      const { data: reviewRows, error: reviewErr } = await supabase
        .from('profile_reviews')
        .select('target_subscription_id, rating, created_at')
        .in('target_subscription_id', ids);
      if (reviewErr) {
        console.warn('GET /api/professionals/directory ratings:', reviewErr.message);
      } else {
        const {
          computeBrokerProfessionalStarRating,
        } = require('./utils/brokerProfessionalStarRating');
        const reviewsBySub = {};
        for (const row of reviewRows || []) {
          const sid = row?.target_subscription_id
            ? String(row.target_subscription_id)
            : '';
          if (!sid) continue;
          if (!reviewsBySub[sid]) reviewsBySub[sid] = [];
          reviewsBySub[sid].push(row);
        }
        for (const sid of Object.keys(reviewsBySub)) {
          const tier = computeBrokerProfessionalStarRating(reviewsBySub[sid]);
          if (tier != null) {
            ratingBySub[sid] = tier;
          }
        }
      }
    }

    const parseJsonArray = value => {
      if (Array.isArray(value)) return value.filter(Boolean).map(v => String(v));
      if (typeof value === 'string') {
        const raw = value.trim();
        if (!raw) return [];
        try {
          const parsed = JSON.parse(raw);
          return Array.isArray(parsed)
            ? parsed.filter(Boolean).map(v => String(v))
            : [];
        } catch (_) {
          return [raw];
        }
      }
      return [];
    };

    const professionals = list.map(row => {
      const subType = String(row.subscription_type || '')
        .trim()
        .toLowerCase();
      const isBroker = subType === 'broker';
      const displayName = isBroker
        ? (row.broker_office_name && String(row.broker_office_name).trim()) ||
        (row.name && String(row.name).trim()) ||
          (row.contact_person_name && String(row.contact_person_name).trim()) ||
          (row.business_name && String(row.business_name).trim()) ||
          'מתווך'
        : (row.name && String(row.name).trim()) ||
        (row.business_name && String(row.business_name).trim()) ||
        (row.contact_person_name && String(row.contact_person_name).trim()) ||
        'בעל מקצוע';
      // The person behind the account (שם הסוכן / בעל המקצוע), shown next to the
      // סוג tag. Null when it would only repeat display_name.
      const normName = v => String(v || '').replace(/\s+/g, ' ').trim();
      const personName =
        (isBroker
          ? [row.name, row.contact_person_name]
          : [row.contact_person_name, row.name]
        )
          .map(normName)
          .find(n => n && !n.includes('@') && n.toLowerCase() !== normName(displayName).toLowerCase()) || null;
      // Pros: סוג = types, tags = התמחויות.
      // Brokers: סוג = תיווך, plus their own תחומי התמחות and אזורי פעילות as
      // two separate chip rows — brokers who never filled the first show only
      // the regions, exactly as before.
      const types = isBroker ? ['תיווך'] : parseJsonArray(row.types);
      const activityRegions = parseJsonArray(row.activity_regions);
      const specializations = parseJsonArray(row.specializations);
      const avatarUrl =
        asPublicImageUrl(row.profile_picture_url) ||
        asPublicImageUrl(row.company_logo_url);
      return {
        id: row.id,
        email: row.email || null,
        subscription_type: isBroker ? 'broker' : 'professional',
        display_name: displayName,
        person_name: personName,
        profile_image_url: avatarUrl,
        directory_cover_url: asPublicImageUrl(row.directory_cover_url),
        directory_video_crop: normalizeDirectoryVideoCrop(row.directory_video_crop),
        video_url: asPublicImageUrl(row.video_url),
        video_hls_url: row.video_hls_url || null,
        video_playback_url: muxVideo.resolveSubscriptionPlaybackUrl(row),
        video_status: row.video_status || null,
        address: row.business_address && String(row.business_address).trim() ? String(row.business_address).trim() : null,
        bio: row.description && String(row.description).trim() ? String(row.description).trim() : null,
        virtual_phone: row.virtual_phone && String(row.virtual_phone).trim() ? String(row.virtual_phone).trim() : null,
        specializations,
        activity_regions: activityRegions,
        types,
        listing_count: listingCountBySub[row.id] || 0,
        average_rating:
          demoStarRating(row) ?? (ratingBySub[row.id] != null ? Number(ratingBySub[row.id]) : 1),
        updated_at: row.updated_at || null,
      };
    });

    res.json({ success: true, professionals });
  } catch (err) {
    console.error('GET /api/professionals/directory:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== PUSH NOTIFICATIONS ====================
// POST /api/push/register — body: { token, email, subscription_id?, platform? }
app.post('/api/push/register', async (req, res) => {
  try {
    await chatPush.registerPushToken(supabase, {
      token: req.body?.token,
      email: req.body?.email,
      subscriptionId:
        req.body?.subscription_id && LISTING_AD_UUID_RE.test(String(req.body.subscription_id).trim())
          ? String(req.body.subscription_id).trim()
          : null,
      platform: req.body?.platform,
    });
    res.json({ success: true });
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

// POST /api/push/unregister — body: { token } (logout / permission revoked)
app.post('/api/push/unregister', async (req, res) => {
  try {
    await chatPush.unregisterPushToken(supabase, req.body?.token);
    res.json({ success: true });
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

// ==================== CHAT ENDPOINTS ====================
// Simple email-based chat: users identified by email (chat_participants.user_id and chat_messages.sender_id/receiver_id store normalized email).

function normEmail(email) {
  return (email != null ? String(email).trim().toLowerCase() : '') || '';
}
const CHAT_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function asPublicImageUrl(value) {
  const raw = value != null ? String(value).trim() : '';
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw) || raw.startsWith('data:')) return raw;
  if (raw.startsWith('//')) return `https:${raw}`;
  // File/blob URLs from local devices are not shareable on web clients.
  if (/^(file:|blob:)/i.test(raw)) return null;
  if (!supabaseUrl || !String(supabaseUrl).trim()) return raw;
  let origin = String(supabaseUrl).trim();
  if (!/^https?:\/\//i.test(origin)) origin = `https://${origin}`;
  try {
    const u = new URL(origin);
    origin = `${u.protocol}//${u.host}`;
  } catch (_) {
    origin = origin.replace(/\/+$/, '');
  }
  if (raw.startsWith('/storage/v1/object/public/')) return `${origin}${raw}`;
  if (raw.startsWith('storage/v1/object/public/')) return `${origin}/${raw}`;
  if (raw.startsWith('/storage/v1/object/sign/')) return `${origin}${raw}`;
  if (raw.startsWith('storage/v1/object/sign/')) return `${origin}/${raw}`;
  if (raw.startsWith('/object/public/')) return `${origin}/storage/v1${raw}`;
  if (raw.startsWith('object/public/')) return `${origin}/storage/v1/${raw}`;
  if (raw.startsWith('/public/')) return `${origin}/storage/v1/object${raw}`;
  if (raw.startsWith('public/')) return `${origin}/storage/v1/object/${raw}`;
  if (raw.startsWith('/profile-pics/')) return `${origin}/storage/v1/object/public${raw}`;
  if (raw.startsWith('profile-pics/')) return `${origin}/storage/v1/object/public/${raw}`;
  if (raw.startsWith('/company-logos/')) return `${origin}/storage/v1/object/public${raw}`;
  if (raw.startsWith('company-logos/')) return `${origin}/storage/v1/object/public/${raw}`;
  if (/^[^/]+\/.+/.test(raw)) return `${origin}/storage/v1/object/public/${raw}`;
  return raw;
}

function getSupabaseHost() {
  if (!supabaseUrl || !String(supabaseUrl).trim()) return null;
  let origin = String(supabaseUrl).trim();
  if (!/^https?:\/\//i.test(origin)) origin = `https://${origin}`;
  try {
    const u = new URL(origin);
    return String(u.host || '').toLowerCase();
  } catch (_) {
    return null;
  }
}

function extractBucketAndPath(value) {
  const raw = value != null ? String(value).trim() : '';
  if (!raw) return null;
  let pathLike = raw;
  if (/^https?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      pathLike = decodeURIComponent(String(u.pathname || ''));
    } catch (_) {
      pathLike = raw;
    }
  }
  if (!pathLike) return null;
  const patterns = [
    /\/storage\/v1\/object\/(?:public|sign)\/([^/]+)\/(.+)$/i,
    /^storage\/v1\/object\/(?:public|sign)\/([^/]+)\/(.+)$/i,
    /\/object\/public\/([^/]+)\/(.+)$/i,
    /^object\/public\/([^/]+)\/(.+)$/i,
    /\/public\/([^/]+)\/(.+)$/i,
    /^public\/([^/]+)\/(.+)$/i,
  ];
  for (const re of patterns) {
    const m = pathLike.match(re);
    if (m && m[1] && m[2]) {
      return { bucket: String(m[1]).trim(), path: String(m[2]).trim() };
    }
  }
  const cleaned = pathLike.replace(/^\/+/, '');
  const m2 = cleaned.match(/^([^/]+)\/(.+)$/);
  if (!m2) return null;
  const bucket = String(m2[1]).trim();
  const path = String(m2[2]).trim();
  if (!bucket || !path) return null;
  return { bucket, path };
}

async function resolveExistingImageUrl(value, cache = null) {
  const normalized = asPublicImageUrl(value);
  if (!normalized) return null;
  const k = String(normalized);
  if (cache && cache.has(k)) return cache.get(k);
  const bp = extractBucketAndPath(k);
  if (!bp || !bp.bucket || !bp.path) {
    if (cache) cache.set(k, normalized);
    return normalized;
  }
  try {
    const { data, error } = await supabase.storage
      .from(bp.bucket)
      .createSignedUrl(bp.path, 60 * 60);
    const out =
      !error && data?.signedUrl && String(data.signedUrl).trim()
        ? String(data.signedUrl).trim()
        : null;
    if (cache) cache.set(k, out);
    return out;
  } catch (_) {
    if (cache) cache.set(k, null);
    return null;
  }
}

function subscriptionProfilePicFromRow(sub) {
  if (!sub) return null;
  return asPublicImageUrl(subscriptionAvatarUrlFromRow(sub));
}

/** PostgREST/Postgres when `group_image_url` migration was not applied yet */
function isMissingGroupImageUrlColumnError(err) {
  const msg = String((err && err.message) || (err && err.details) || err || '');
  const code = String((err && err.code) || '');
  return (
    /group_image_url/i.test(msg) &&
    (/does not exist/i.test(msg) ||
      /42703/i.test(msg) ||
      /undefined column/i.test(msg) ||
      /schema cache/i.test(msg) ||
      /PGRST204/i.test(code))
  );
}

/** When `group_description` migration was not applied yet */
function isMissingGroupDescriptionColumnError(err) {
  const msg = String((err && err.message) || (err && err.details) || err || '');
  const code = String((err && err.code) || '');
  return (
    /group_description/i.test(msg) &&
    (/does not exist/i.test(msg) ||
      /42703/i.test(msg) ||
      /undefined column/i.test(msg) ||
      /schema cache/i.test(msg) ||
      /PGRST204/i.test(code))
  );
}

function isMissingGroupCreatorEmailColumnError(err) {
  const msg = String((err && err.message) || (err && err.details) || err || '');
  const code = String((err && err.code) || '');
  return (
    /group_creator_email/i.test(msg) &&
    (/does not exist/i.test(msg) ||
      /42703/i.test(msg) ||
      /undefined column/i.test(msg) ||
      /schema cache/i.test(msg) ||
      /PGRST204/i.test(code))
  );
}

function isMissingGroupRoleColumnError(err) {
  const msg = String((err && err.message) || (err && err.details) || err || '');
  const code = String((err && err.code) || '');
  return (
    /group_role/i.test(msg) &&
    (/does not exist/i.test(msg) ||
      /42703/i.test(msg) ||
      /undefined column/i.test(msg) ||
      /schema cache/i.test(msg) ||
      /PGRST204/i.test(code))
  );
}

function isMissingGroupKindColumnError(err) {
  const msg = String((err && err.message) || (err && err.details) || err || '');
  const code = String((err && err.code) || '');
  return (
    /group_kind/i.test(msg) &&
    (/does not exist/i.test(msg) ||
      /42703/i.test(msg) ||
      /undefined column/i.test(msg) ||
      /schema cache/i.test(msg) ||
      /PGRST204/i.test(code))
  );
}

function normalizeChatGroupKind(raw) {
  const k = raw != null ? String(raw).trim().toLowerCase() : '';
  if (k === 'brokers' || k === 'open' || k === 'customers') return k;
  return 'customers';
}

function isRegularSubscriptionTypeForGroup(st) {
  return !isB2BSubscriptionType(st);
}

function isOpenChatGroupCreatorType(st) {
  const t = String(st || '').trim().toLowerCase();
  return (
    isRegularSubscriptionTypeForGroup(t) ||
    t === 'professional' ||
    t === 'company' ||
    t === 'business' ||
    t === 'project_marketer'
  );
}

function isBrokerSubscriptionTypeForGroup(st) {
  return String(st || '').trim().toLowerCase() === 'broker';
}

/** Infer group_kind for legacy rows created before migration-chat-group-kind.sql. */
function inferLegacyChatGroupKind(typeByEmail, creatorEmailNorm) {
  const emails = Object.keys(typeByEmail || {});
  const types = emails.map((e) => typeByEmail[e]).filter(Boolean);
  const hasBroker = types.some(isBrokerSubscriptionTypeForGroup);
  const hasRegular = types.some(isRegularSubscriptionTypeForGroup);
  const hasPro = types.some((t) => String(t).trim().toLowerCase() === 'professional');
  const hasCompany = types.some(isCompanyLikeSubscriptionType);
  const hasMarketer = types.some(
    (t) => String(t).trim().toLowerCase() === 'project_marketer',
  );
  if (hasBroker && !hasRegular && !hasPro && !hasCompany && !hasMarketer) return 'brokers';
  if (
    hasPro ||
    hasCompany ||
    hasMarketer ||
    (hasBroker && (hasRegular || hasPro || hasCompany || hasMarketer))
  ) {
    return 'open';
  }
  const creatorType = creatorEmailNorm ? typeByEmail[normEmail(creatorEmailNorm)] : null;
  const ct = creatorType != null ? String(creatorType).trim().toLowerCase() : '';
  if (ct === 'professional' || ct === 'project_marketer' || isRegularSubscriptionTypeForGroup(ct)) {
    return 'open';
  }
  return 'customers';
}

function memberAllowedForGroupKind(st, groupKind) {
  const kind = normalizeChatGroupKind(groupKind);
  if (kind === 'open') return true;
  if (kind === 'brokers') return isBrokerSubscriptionTypeForGroup(st);
  return isRegularSubscriptionTypeForGroup(st);
}

function groupKindMemberError(kind) {
  const k = normalizeChatGroupKind(kind);
  if (k === 'brokers') return 'בקבוצת מתווכים ניתן לצרף רק מתווכים';
  if (k === 'open') return 'לא ניתן לצרף משתמש זה לקבוצה';
  return 'בקבוצה רגילה ניתן לצרף רק משתמשים רגילים';
}

/** Normalize participant role; infer owner from conversation creator email when column absent in row. */
function resolvedGroupRole(partRow, creatorEmailNorm) {
  const raw = partRow?.group_role != null ? String(partRow.group_role).trim().toLowerCase() : '';
  if (raw === 'owner' || raw === 'manager' || raw === 'member') return raw;
  const uid = normEmail(partRow?.user_id);
  const cr = creatorEmailNorm ? normEmail(creatorEmailNorm) : '';
  if (cr && uid && cr === uid) return 'owner';
  return 'member';
}

/** ads.category → Hebrew badge on chat list (when last message has listing_id) */
const CHAT_LISTING_CATEGORY_LABELS = {
  1: 'חדש מקבלן',
  2: 'משרדים',
  3: 'שותפים',
  4: 'גלובל',
  5: 'BNB',
  6: 'מגזר דתי',
  7: 'קרקעות',
  8: 'מסחרי',
  9: 'נכסים',
  10: 'דירות',
  12: 'יוקרה',
};

/** Accept standard hyphenated UUIDs from clients (any version). */
const CHAT_LISTING_ID_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * System account that DMs professionals about new posts matching their type.
 * Not a real login — identified purely by this fixed email as sender_id/chat_participants.user_id
 * (same TEXT-keyed identity model as regular users), with a fixed display name stored on
 * chat_participants at conversation-creation time (mirrors receiver_display_name pattern below).
 */
const PROFESSIONAL_UPDATES_SENDER_EMAIL = 'updates@pi-professional-alerts.internal';
const PROFESSIONAL_UPDATES_SENDER_NAME = 'עדכונים על פוסטים רלוונטים';

/**
 * Validates client-supplied types. Same list as the post-target sheet
 * (PROFESSIONAL_FILTER_TYPES): professional trades, plus תיווך for brokers.
 */
const PROFESSIONAL_NOTIFY_TYPES = new Set([
  'תיווך',
  'עורך דין',
  'עיצוב פנים',
  'יועץ משכנתאות',
  'שמאות',
  'אדריכלות',
  'מלווה משקיעים',
]);

/** subscriptions.types is JSONB; may already be an array or a JSON/CSV string depending on write path. */
function parseSubscriptionTypesList(raw) {
  if (Array.isArray(raw)) return raw.map(t => String(t || '').trim()).filter(Boolean);
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map(t => String(t || '').trim()).filter(Boolean);
    } catch (_) {
      /* not JSON — fall through to CSV split */
    }
    return raw.split(',').map(t => t.trim()).filter(Boolean);
  }
  return [];
}

/** Find (or create) the 1:1 conversation between two identities, tagging participant display info when new. */
async function findOrCreateDirectConversationByEmail(
  emailA,
  emailB,
  { displayNameA = null, displayNameB = null } = {},
) {
  const a = normEmail(emailA);
  const b = normEmail(emailB);
  if (!a || !b) return null;

  const { data: aConvs } = await supabase
    .from('chat_participants')
    .select('conversation_id')
    .eq('user_id', a);
  const aConvIds = (aConvs || []).map(p => p.conversation_id);
  if (aConvIds.length > 0) {
    const { data: otherIn } = await supabase
      .from('chat_participants')
      .select('conversation_id')
      .eq('user_id', b)
      .in('conversation_id', aConvIds);
    for (const row of otherIn || []) {
      const { data: parts } = await supabase
        .from('chat_participants')
        .select('user_id')
        .eq('conversation_id', row.conversation_id);
      const emails = (parts || []).map(p => normEmail(p.user_id));
      if (emails.length === 2 && emails.includes(a) && emails.includes(b)) {
        return row.conversation_id;
      }
    }
  }

  const { data: newConv, error: newConvErr } = await supabase
    .from('chat_conversations')
    .insert({ type: 'direct' })
    .select('id')
    .single();
  if (newConvErr || !newConv?.id) {
    console.error('[professional-notify] failed to create conversation:', newConvErr?.message);
    return null;
  }
  const convId = newConv.id;
  const { error: insertPartsErr } = await supabase.from('chat_participants').insert([
    { conversation_id: convId, user_id: a },
    { conversation_id: convId, user_id: b },
  ]);
  if (insertPartsErr) {
    console.error('[professional-notify] failed to add participants:', insertPartsErr.message);
    return null;
  }
  // Best-effort — older DBs without a display_name column just skip this silently.
  try {
    if (displayNameA != null) {
      const u = await supabase
        .from('chat_participants')
        .update({ display_name: displayNameA })
        .eq('conversation_id', convId)
        .eq('user_id', a);
      if (u.error && !isMissingColumnError(u.error)) {
        console.warn('[professional-notify] set display_name (A):', u.error.message);
      }
    }
    if (displayNameB != null) {
      const u = await supabase
        .from('chat_participants')
        .update({ display_name: displayNameB })
        .eq('conversation_id', convId)
        .eq('user_id', b);
      if (u.error && !isMissingColumnError(u.error)) {
        console.warn('[professional-notify] set display_name (B):', u.error.message);
      }
    }
  } catch (_) {
    /* best-effort */
  }
  return convId;
}

/** Tolerant insert — degrades gracefully if migration-chat-professional-notification.sql hasn't run yet. */
async function insertProfessionalNotificationMessage({
  conversationId,
  receiverEmail,
  body,
  listingId,
  senderEmail = PROFESSIONAL_UPDATES_SENDER_EMAIL,
}) {
  const basePayload = {
    conversation_id: conversationId,
    sender_id: senderEmail,
    receiver_id: receiverEmail,
    body,
    listing_id: listingId,
    is_listing_share: true,
  };
  let r = await supabase
    .from('chat_messages')
    .insert({ ...basePayload, is_professional_notification: true });
  if (!r.error) return true;
  if (!isMissingColumnError(r.error)) {
    console.error('[professional-notify] insert message failed:', r.error.message);
    return false;
  }
  r = await supabase.from('chat_messages').insert(basePayload);
  if (r.error) {
    console.error('[professional-notify] insert message (fallback) failed:', r.error.message);
    return false;
  }
  return true;
}

/** System sender for broker "עדכון נכסים חדשים" alerts (sync with pi-front chatDefaults). */
const PROPERTY_ALERTS_SENDER_EMAIL = 'alerts@pi-property-alerts.internal';
const PROPERTY_ALERTS_SENDER_NAME = 'עדכון נכסים חדשים';

/** One property alert: DM from the "עדכון נכסים חדשים" bot with the listing attached. */
async function sendPropertyAlertChat({ receiverEmail, body, listingId }) {
  const convId = await findOrCreateDirectConversationByEmail(
    PROPERTY_ALERTS_SENDER_EMAIL,
    receiverEmail,
    { displayNameA: PROPERTY_ALERTS_SENDER_NAME },
  );
  if (!convId) return false;
  const ok = await insertProfessionalNotificationMessage({
    conversationId: convId,
    receiverEmail,
    body,
    listingId,
    senderEmail: PROPERTY_ALERTS_SENDER_EMAIL,
  });
  if (ok) {
    await chatPush.notifyChatMessage(supabase, {
      conversationId: convId,
      senderEmail: PROPERTY_ALERTS_SENDER_EMAIL,
      recipientEmails: [receiverEmail],
      body,
      mediaType: null,
      listingShare: true,
      isGroup: false,
    });
  }
  return ok;
}

/**
 * After a feed post is published, DM every matching professional whose registered
 * types overlap the selected ones, and every broker when תיווך is selected.
 * Excludes the poster. Best-effort — publish never fails because of this.
 */
async function loadPostNotifySubscriptions(subscriptionType) {
  const { data, error } = await supabase
    .from('subscriptions')
    .select('id, email, types, subscription_type, block_relevant_post_updates')
    .eq('subscription_type', subscriptionType);
  if (error && isMissingBlockOffersColumnError(error)) {
    const fb = await supabase
      .from('subscriptions')
      .select('id, email, types, subscription_type')
      .eq('subscription_type', subscriptionType);
    if (fb.error) {
      console.error('[professional-notify] subscriptions lookup failed:', fb.error.message);
      return [];
    }
    return fb.data || [];
  }
  if (error) {
    console.error('[professional-notify] subscriptions lookup failed:', error.message);
    return [];
  }
  return data || [];
}

async function notifyProfessionalsAboutPost(ad, requestedTypesRaw) {
  const requestedTypes = (Array.isArray(requestedTypesRaw) ? requestedTypesRaw : [])
    .map(t => String(t || '').trim())
    .filter(t => t && PROFESSIONAL_NOTIFY_TYPES.has(t));
  if (requestedTypes.length === 0) return;
  const posterEmail = normEmail(ad?.creator_email);

  const professionalRows = await loadPostNotifySubscriptions('professional');
  const brokerRows = requestedTypes.includes('תיווך')
    ? await loadPostNotifySubscriptions('broker')
    : [];

  const matches = [...professionalRows, ...brokerRows].filter(row => {
    const email = normEmail(row.email);
    if (!email || email === posterEmail) return false;
    if (row.block_relevant_post_updates === true) return false;
    const subType = String(row.subscription_type || '').trim().toLowerCase();
    if (subType === 'broker') return requestedTypes.includes('תיווך');
    const types = parseSubscriptionTypesList(row.types);
    return types.some(t => requestedTypes.includes(t));
  });
  if (matches.length === 0) return;

  const typesLabel = requestedTypes.join(', ');
  const posterName =
    (ad?.creator_name && String(ad.creator_name).trim()) || 'משתמש';
  const body = `${posterName} פרסם/ה פוסט חדש שעשוי לעניין אותך בתחום: ${typesLabel}`;

  for (const row of matches) {
    const receiverEmail = normEmail(row.email);
    try {
      const convId = await findOrCreateDirectConversationByEmail(
        PROFESSIONAL_UPDATES_SENDER_EMAIL,
        receiverEmail,
        { displayNameA: PROFESSIONAL_UPDATES_SENDER_NAME },
      );
      if (!convId) continue;
      const ok = await insertProfessionalNotificationMessage({
        conversationId: convId,
        receiverEmail,
        body,
        listingId: ad.id,
      });
      if (ok) {
        await chatPush.notifyChatMessage(supabase, {
          conversationId: convId,
          senderEmail: PROFESSIONAL_UPDATES_SENDER_EMAIL,
          recipientEmails: [receiverEmail],
          body,
          mediaType: null,
          listingShare: true,
          isGroup: false,
        });
      }
    } catch (notifyErr) {
      console.error(
        '[professional-notify] failed for',
        receiverEmail,
        notifyErr?.message,
      );
    }
  }
}

/** Matches Pi Chat offer templates — sync with pi-front ChatScreen markers */
const CHAT_EXCLUSIVE_OFFER_BODY_MARKER = 'להציע בלעדיות על הנכס';
/** Broker→broker collaboration offer (same workflow, different copy). */
const CHAT_COLLAB_OFFER_BODY_MARKER = 'להציע שיתוף פעולה על הנכס';

function chatOfferKindFromBody(body) {
  const text = String(body || '');
  if (text.includes(CHAT_COLLAB_OFFER_BODY_MARKER)) return 'collab';
  if (text.includes(CHAT_EXCLUSIVE_OFFER_BODY_MARKER)) return 'exclusive';
  return null;
}

function isMissingExclusiveOfferTableError(err) {
  const msg = String((err && err.message) || (err && err.details) || err || '');
  const code = String((err && err.code) || '');
  return (
    /chat_exclusive_offers/i.test(msg) &&
    (/does not exist/i.test(msg) ||
      /42703/i.test(msg) ||
      /undefined (column|table)/i.test(msg) ||
      /schema cache/i.test(msg) ||
      /PGRST205/i.test(code) ||
      /PGRST204/i.test(code))
  );
}

async function upsertExclusiveOfferPending(supabase, { convId, body, listingId, brokerEmail, ownerEmail }) {
  const offerKind = chatOfferKindFromBody(body);
  if (!convId || !listingId || !body || !offerKind) return;
  const bodyText = String(body);
  const monthsMatch = bodyText.match(/בתוך\s+(\d+)\s+חודשים/);
  let months = monthsMatch ? parseInt(monthsMatch[1], 10) : null;
  // Singular Hebrew: "בתוך חודש" = 1 month (sale/rent templates).
  if (!Number.isFinite(months) && /בתוך\s+חודש/.test(bodyText)) {
    months = 1;
  }
  const row = {
    conversation_id: convId,
    listing_id: listingId,
    broker_email: brokerEmail,
    owner_email: ownerEmail,
    status: 'pending',
    months_committed: Number.isFinite(months) ? months : null,
    offer_kind: offerKind,
    updated_at: new Date().toISOString(),
  };
  let r = await supabase.from('chat_exclusive_offers').upsert(row, { onConflict: 'conversation_id' });
  // Older DBs without offer_kind — retry without that column.
  if (
    r.error &&
    /offer_kind/i.test(String(r.error.message || '')) &&
    !isMissingExclusiveOfferTableError(r.error)
  ) {
    delete row.offer_kind;
    r = await supabase.from('chat_exclusive_offers').upsert(row, { onConflict: 'conversation_id' });
  }
  if (r.error && !isMissingExclusiveOfferTableError(r.error)) {
    console.warn('[chat] exclusive offer upsert:', r.error.message);
  }
}

async function chatSelfRefsForEmail(userEmail) {
  const email = normEmail(userEmail);
  const selfRefs = new Set();
  if (email) selfRefs.add(email);
  try {
    const { data: meSub } = await supabase
      .from('subscriptions')
      .select('id, email')
      .ilike('email', email)
      .maybeSingle();
    if (meSub?.id) selfRefs.add(String(meSub.id).trim().toLowerCase());
    if (meSub?.email) selfRefs.add(normEmail(meSub.email));
  } catch (_) {
    /* ignore */
  }
  return selfRefs;
}

function isChatSelfRef(ref, selfRefs) {
  const v = ref != null ? String(ref).trim().toLowerCase() : '';
  if (!v || !selfRefs) return false;
  if (selfRefs.has(v)) return true;
  const em = normEmail(v);
  return em ? selfRefs.has(em) : false;
}

function peerLastReadAtFromParticipants(parts, selfRefs) {
  const others = (parts || []).filter((p) => !isChatSelfRef(p.user_id, selfRefs));
  if (others.length === 0) return null;
  let minTs = null;
  for (const p of others) {
    if (!p.last_read_at) return null;
    const t = new Date(p.last_read_at).getTime();
    if (!Number.isFinite(t)) return null;
    if (minTs == null || t < minTs) minTs = t;
  }
  return minTs != null ? new Date(minTs).toISOString() : null;
}

async function loadPeerLastReadAt(conversationId, selfRefs) {
  if (!conversationId) return null;
  const { data: parts, error } = await supabase
    .from('chat_participants')
    .select('user_id, last_read_at')
    .eq('conversation_id', conversationId);
  if (error) {
    if (!isMissingColumnError(error)) {
      console.warn('[chat] loadPeerLastReadAt:', error.message);
    }
    return null;
  }
  return peerLastReadAtFromParticipants(parts, selfRefs);
}

function messageIsReadByPeer(createdAt, peerLastReadAt) {
  if (!createdAt || !peerLastReadAt) return false;
  const createdMs = new Date(createdAt).getTime();
  const readMs = new Date(peerLastReadAt).getTime();
  return Number.isFinite(createdMs) && Number.isFinite(readMs) && createdMs <= readMs;
}

// GET /api/chat/unread-count?user_email=...&after=:iso_timestamp
async function markChatConversationRead(userEmail, conversationId, selfRefs = null) {
  if (!userEmail || !conversationId) return;
  const now = new Date().toISOString();
  let refs =
    selfRefs && typeof selfRefs.size === 'number' && selfRefs.size > 0
      ? [...selfRefs]
      : null;
  if (!refs) {
    const resolved = await chatSelfRefsForEmail(userEmail);
    refs = [...resolved];
  }
  if (!refs.includes(userEmail)) refs.push(userEmail);
  const upd = await supabase
    .from('chat_participants')
    .update({ last_read_at: now })
    .eq('conversation_id', conversationId)
    .in('user_id', refs);
  if (upd.error && !isMissingColumnError(upd.error)) {
    console.warn('[chat] markChatConversationRead:', upd.error.message);
  }
}

const CHAT_MESSAGE_SELECT_FULL =
  'id, sender_id, body, created_at, media_type, media_url, listing_id, is_listing_share, is_professional_notification';
const CHAT_MESSAGE_SELECT_NO_PROFESSIONAL_NOTIFICATION =
  'id, sender_id, body, created_at, media_type, media_url, listing_id, is_listing_share';
const CHAT_MESSAGE_SELECT_FALLBACK =
  'id, sender_id, body, created_at, media_type, media_url, listing_id';
/** Cap initial thread payload so opening a chat stays fast on long histories. */
const CHAT_MESSAGES_INITIAL_LIMIT = 100;

function mapChatMessageRow(
  m,
  myEmail,
  {
    withMedia = true,
    withListingShare = true,
    withProfessionalNotification = true,
    peerLastReadAt = null,
  } = {},
) {
  const isMe = normEmail(m.sender_id) === myEmail;
  return {
    id: m.id,
    senderId: m.sender_id,
    body: m.body,
    mediaType: withMedia ? (m.media_type || null) : null,
    mediaUrl: withMedia ? (m.media_url || null) : null,
    listingId: m.listing_id != null ? String(m.listing_id) : null,
    listingShare:
      withListingShare && m.is_listing_share === true
        ? true
        : withListingShare && m.is_listing_share === false
          ? false
          : undefined,
    isProfessionalNotification:
      withProfessionalNotification && m.is_professional_notification === true,
    createdAt: m.created_at,
    isMe,
    isRead: isMe && messageIsReadByPeer(m.created_at, peerLastReadAt),
  };
}

async function loadChatMessagesForConversation(
  conversationId,
  myEmail,
  { limit = CHAT_MESSAGES_INITIAL_LIMIT, peerLastReadAt = null } = {},
) {
  const cap = Number(limit);
  const useCap = Number.isFinite(cap) && cap > 0;
  const runSelect = async (selectCols, withListingShare, withProfessionalNotification) => {
    let q = supabase
      .from('chat_messages')
      .select(selectCols)
      .eq('conversation_id', conversationId);
    if (useCap) {
      q = q.order('created_at', { ascending: false }).limit(cap);
    } else {
      q = q.order('created_at', { ascending: true });
    }
    const r = await q;
    if (r.error) return { error: r.error, rows: null };
    let rows = r.data || [];
    if (useCap) rows = rows.slice().reverse();
    return {
      error: null,
      rows: rows.map((m) =>
        mapChatMessageRow(m, myEmail, {
          withMedia: selectCols.includes('media_type'),
          withListingShare,
          withProfessionalNotification,
          peerLastReadAt,
        }),
      ),
    };
  };

  let r = await runSelect(CHAT_MESSAGE_SELECT_FULL, true, true);
  if (!r.error) return r.rows;
  if (!isMissingColumnError(r.error)) throw r.error;
  r = await runSelect(CHAT_MESSAGE_SELECT_NO_PROFESSIONAL_NOTIFICATION, true, false);
  if (!r.error) return r.rows;
  if (!isMissingColumnError(r.error)) throw r.error;
  r = await runSelect(CHAT_MESSAGE_SELECT_FALLBACK, false, false);
  if (r.error) throw r.error;
  return r.rows;
}

async function userCanAccessConversation(userEmail, conversationId) {
  if (!userEmail || !conversationId) return false;
  const selfRefs = new Set([userEmail]);
  const { data: meSub } = await supabase
    .from('subscriptions')
    .select('id, email')
    .ilike('email', userEmail)
    .maybeSingle();
  if (meSub?.id) selfRefs.add(String(meSub.id).trim().toLowerCase());
  if (meSub?.email) selfRefs.add(normEmail(meSub.email));
  const refs = [...selfRefs];
  const { data: parts, error } = await supabase
    .from('chat_participants')
    .select('user_id')
    .eq('conversation_id', conversationId)
    .in('user_id', refs);
  if (error) return false;
  return (parts || []).length > 0;
}

function buildUnreadCountByConversation(convIds, lastMessages, isSelfRef, lastReadByConv = {}) {
  const unreadByConvId = {};
  (convIds || []).forEach((id) => {
    unreadByConvId[id] = 0;
  });
  (lastMessages || []).forEach((m) => {
    const cid = m.conversation_id;
    if (!cid || isSelfRef(m.sender_id)) return;
    const lastRead = lastReadByConv[cid];
    if (lastRead && new Date(m.created_at) <= new Date(lastRead)) return;
    unreadByConvId[cid] = (unreadByConvId[cid] || 0) + 1;
  });
  return unreadByConvId;
}

async function countUnreadChatMessagesForUser(userEmail) {
  const selfRefs = await chatSelfRefsForEmail(userEmail);
  const refs = [...selfRefs];
  if (refs.length === 0) return 0;

  let myPartsRes = await supabase
    .from('chat_participants')
    .select('conversation_id, last_read_at')
    .in('user_id', refs);
  if (myPartsRes.error && isMissingColumnError(myPartsRes.error)) {
    myPartsRes = await supabase
      .from('chat_participants')
      .select('conversation_id')
      .in('user_id', refs);
  }
  if (myPartsRes.error) {
    console.error('countUnreadChatMessagesForUser participants:', myPartsRes.error.message);
    return 0;
  }

  const myParts = myPartsRes.data || [];
  const convIds = [...new Set(myParts.map((p) => p.conversation_id).filter(Boolean))];
  if (convIds.length === 0) return 0;

  const lastReadByConv = {};
  myParts.forEach((p) => {
    const cid = p.conversation_id;
    if (!cid) return;
    const ts = p.last_read_at || null;
    if (!lastReadByConv[cid]) {
      lastReadByConv[cid] = ts;
      return;
    }
    if (ts && (!lastReadByConv[cid] || new Date(ts) > new Date(lastReadByConv[cid]))) {
      lastReadByConv[cid] = ts;
    }
  });

  // Messages from people this user blocked are hidden, so they don't count either.
  const ignoredSenders = [...refs, ...(await accountSafety.blockedRefsFor(userEmail))];
  const inList = `(${ignoredSenders
    .map((r) => `"${String(r).replace(/"/g, '')}"`)
    .join(',')})`;

  let total = 0;
  const chunkSize = 12;
  for (let i = 0; i < convIds.length; i += chunkSize) {
    const chunk = convIds.slice(i, i + chunkSize);
    const counts = await Promise.all(
      chunk.map(async (cid) => {
        let q = supabase
          .from('chat_messages')
          .select('id', { count: 'exact', head: true })
          .eq('conversation_id', cid)
          .not('sender_id', 'in', inList);
        const lastRead = lastReadByConv[cid];
        if (lastRead) q = q.gt('created_at', lastRead);
        const { count, error } = await q;
        if (error) {
          console.warn('countUnreadChatMessagesForUser conv', cid, error.message);
          return 0;
        }
        return typeof count === 'number' ? count : 0;
      }),
    );
    total += counts.reduce((sum, n) => sum + n, 0);
  }
  return total;
}

app.get('/api/chat/unread-count', async (req, res) => {
  try {
    const userEmail = normEmail(req.query.user_email);
    if (!userEmail) return res.status(400).json({ success: false, error: 'user_email required' });
    // Ignore `after`: the app used it as "last opened the inbox", which hid
    // real unread messages and left the badge stuck at 0 or at the Pi +1.
    const count = await countUnreadChatMessagesForUser(userEmail);
    res.json({ success: true, count });
  } catch (err) {
    console.error('GET /api/chat/unread-count:', err);
    res.json({ success: true, count: 0 });
  }
});

/** Inbox list preview for shared feed posts (not plain body "פוסט"). */
const CHAT_SHARED_POST_LIST_PREVIEW = 'פוסט משותף';

function chatLastMessageIsSharedPost(row) {
  if (!row) return false;
  if (row.is_listing_share === true || row.is_listing_share === 'true') return true;
  const lid = row.listing_id != null && String(row.listing_id).trim() !== '';
  if (!lid) return false;
  const mt = String(row.media_type || '').trim().toLowerCase();
  const body = String(row.body || '').trim();
  if (mt === 'image') return true;
  if (!body) return true;
  if (body === 'פוסט' || body === CHAT_SHARED_POST_LIST_PREVIEW) return true;
  if (/^פוסט\s*$/u.test(body)) return true;
  return false;
}

function chatPreviewFromLastMessage(row) {
  if (!row) return { preview: '', lastMessageIsSharedPost: false };
  const shared = chatLastMessageIsSharedPost(row);
  const body = String(row.body || '').trim();
  if (shared) {
    const generic =
      !body ||
      body === 'פוסט' ||
      body === CHAT_SHARED_POST_LIST_PREVIEW ||
      /^פוסט\s*$/u.test(body);
    if (generic) {
      return { preview: CHAT_SHARED_POST_LIST_PREVIEW, lastMessageIsSharedPost: true };
    }
    return { preview: body.slice(0, 120), lastMessageIsSharedPost: true };
  }
  if (body) return { preview: body.slice(0, 120), lastMessageIsSharedPost: false };
  const mt = String(row.media_type || '').trim().toLowerCase();
  if (mt === 'image') return { preview: 'תמונה', lastMessageIsSharedPost: false };
  if (mt === 'audio') return { preview: 'הודעה קולית', lastMessageIsSharedPost: false };
  return { preview: '', lastMessageIsSharedPost: false };
}

// GET /api/chat/conversations?user_email=...
app.get('/api/chat/conversations', async (req, res) => {
  try {
    const userEmail = normEmail(req.query.user_email);
    if (!userEmail) return res.status(400).json({ success: false, error: 'user_email required' });
    const selfRefs = new Set([userEmail]);
    const { data: meSub } = await supabase
      .from('subscriptions')
      .select('id, email')
      .ilike('email', userEmail)
      .maybeSingle();
    if (meSub?.id) selfRefs.add(String(meSub.id).trim().toLowerCase());
    if (meSub?.email) selfRefs.add(normEmail(meSub.email));
    const isSelfRef = (ref) => {
      const v = ref != null ? String(ref).trim().toLowerCase() : '';
      if (!v) return false;
      if (selfRefs.has(v)) return true;
      const em = normEmail(v);
      return em ? selfRefs.has(em) : false;
    };

    let myParts = [];
    const myPartsRes = await supabase
      .from('chat_participants')
      .select('conversation_id, last_read_at')
      .eq('user_id', userEmail);
    if (myPartsRes.error && isMissingColumnError(myPartsRes.error)) {
      const fb = await supabase
      .from('chat_participants')
      .select('conversation_id')
      .eq('user_id', userEmail);
      myParts = fb.data || [];
    } else {
      myParts = myPartsRes.data || [];
    }
    const convIds = [...new Set((myParts || []).map(p => p.conversation_id))];
    if (convIds.length === 0) return res.json({ success: true, conversations: [] });
    const lastReadByConv = {};
    (myParts || []).forEach((p) => {
      lastReadByConv[p.conversation_id] = p.last_read_at || null;
    });

    const { data: allParticipants } = await supabase
      .from('chat_participants')
      .select('conversation_id, user_id, display_name, profile_picture_url, last_read_at')
      .in('conversation_id', convIds);
    const participantsByConv = {};
    (allParticipants || []).forEach(p => {
      if (!participantsByConv[p.conversation_id]) participantsByConv[p.conversation_id] = [];
      participantsByConv[p.conversation_id].push(p);
    });

    let offerStatusByConvId = {};
    let offerKindByConvId = {};
    const eoList = await supabase
      .from('chat_exclusive_offers')
      .select('conversation_id, status, offer_kind')
      .in('conversation_id', convIds);
    if (!eoList.error && eoList.data) {
      eoList.data.forEach((r) => {
        offerStatusByConvId[r.conversation_id] = r.status;
        const kind = String(r.offer_kind || '').trim().toLowerCase();
        offerKindByConvId[r.conversation_id] =
          kind === 'collab' ? 'collab' : 'exclusive';
      });
    } else if (
      eoList.error &&
      /offer_kind/i.test(String(eoList.error.message || ''))
    ) {
      const eoFallback = await supabase
        .from('chat_exclusive_offers')
        .select('conversation_id, status')
        .in('conversation_id', convIds);
      if (!eoFallback.error && eoFallback.data) {
        eoFallback.data.forEach((r) => {
          offerStatusByConvId[r.conversation_id] = r.status;
          offerKindByConvId[r.conversation_id] = 'exclusive';
        });
      }
    } else if (eoList.error && !isMissingExclusiveOfferTableError(eoList.error)) {
      console.warn('GET /api/chat/conversations exclusive offers:', eoList.error.message);
    }

    let { data: convs, error: convsSelectErr } = await supabase
      .from('chat_conversations')
      .select('id, last_message_at, type, title, group_image_url')
      .in('id', convIds)
      .order('last_message_at', { ascending: false, nullsFirst: false });
    if (convsSelectErr && isMissingGroupImageUrlColumnError(convsSelectErr)) {
      const fb = await supabase
        .from('chat_conversations')
        .select('id, last_message_at, type, title')
        .in('id', convIds)
        .order('last_message_at', { ascending: false, nullsFirst: false });
      convs = fb.data;
    }

    let lastMessages;
    /** Include is_listing_share when column exists so inbox preview matches shared-post format (see chatPreviewFromLastMessage). */
    const lm1 = await supabase
      .from('chat_messages')
      .select(
        'conversation_id, body, created_at, sender_id, media_type, listing_id, is_listing_share',
      )
      .in('conversation_id', convIds);
    if (lm1.error) {
      const lm2 = await supabase
        .from('chat_messages')
        .select('conversation_id, body, created_at, sender_id, media_type, listing_id')
        .in('conversation_id', convIds);
      if (lm2.error) {
        const lm3 = await supabase
          .from('chat_messages')
          .select('conversation_id, body, created_at, sender_id, listing_id')
          .in('conversation_id', convIds);
        lastMessages = lm3.error ? [] : lm3.data;
        if (lm3.error && !isMissingColumnError(lm3.error)) {
          console.error('GET /api/chat/conversations last messages:', lm3.error.message);
        }
      } else {
        lastMessages = lm2.data;
      }
    } else {
      lastMessages = lm1.data;
    }
    const lastByConv = {};
    (lastMessages || []).forEach(m => {
      if (!lastByConv[m.conversation_id] || new Date(m.created_at) > new Date(lastByConv[m.conversation_id].created_at)) {
        lastByConv[m.conversation_id] = m;
      }
    });
    const unreadByConvId = buildUnreadCountByConversation(
      convIds,
      lastMessages,
      isSelfRef,
      lastReadByConv,
    );

    /** Newest message in thread that carries listing_id (so badges survive when latest text msg omitted listing_id). */
    const latestListingIdByConv = {};
    (lastMessages || []).forEach(m => {
      const lid = m.listing_id;
      if (lid == null || String(lid).trim() === '') return;
      const cid = m.conversation_id;
      const prev = latestListingIdByConv[cid];
      if (!prev || new Date(m.created_at) > new Date(prev.at)) {
        latestListingIdByConv[cid] = { listing_id: lid, at: m.created_at };
      }
    });

    const listingIds = [...new Set(
      [
        ...Object.values(lastByConv).map(m => m.listing_id),
        ...Object.values(latestListingIdByConv).map(x => x.listing_id),
      ].filter(id => id != null && String(id).trim() !== ''),
    )];
    const adsByListingId = {};
    /** ad id → 1-based index by upload order for that publisher (subscription_id, else owner_id-only). */
    let listingUploadOrderById = {};
    if (listingIds.length > 0) {
      const { data: adRows } = await supabase
        .from('ads')
        .select('id, category, subscription_id, owner_id, created_at')
        .in('id', listingIds);
      (adRows || []).forEach(a => {
        adsByListingId[String(a.id)] = a;
      });

      const subIds = [...new Set((adRows || []).map(a => a.subscription_id).filter(Boolean))];
      const ownerIdsForRank = [
        ...new Set(
          (adRows || [])
            .filter(a => !a.subscription_id && a.owner_id)
            .map(a => String(a.owner_id).trim())
            .filter(Boolean),
        ),
      ];

      const publisherAds = [];
      if (subIds.length > 0) {
        const { data: subAds } = await supabase
          .from('ads')
          .select('id, created_at, subscription_id, owner_id')
          .in('subscription_id', subIds);
        publisherAds.push(...(subAds || []));
      }
      if (ownerIdsForRank.length > 0) {
        const { data: ownAds } = await supabase
          .from('ads')
          .select('id, created_at, subscription_id, owner_id')
          .in('owner_id', ownerIdsForRank)
          .is('subscription_id', null);
        publisherAds.push(...(ownAds || []));
      }

      const seenPub = new Set();
      const uniquePublisherAds = [];
      for (const a of publisherAds) {
        const k = String(a.id);
        if (seenPub.has(k)) continue;
        seenPub.add(k);
        uniquePublisherAds.push(a);
      }

      const byPublisherKey = {};
      for (const a of uniquePublisherAds) {
        const key = a.subscription_id
          ? `s:${a.subscription_id}`
          : a.owner_id
            ? `o:${String(a.owner_id).trim()}`
            : null;
        if (!key) continue;
        if (!byPublisherKey[key]) byPublisherKey[key] = [];
        byPublisherKey[key].push(a);
      }
      for (const key of Object.keys(byPublisherKey)) {
        const list = byPublisherKey[key].sort((x, y) => {
          const tx = new Date(x.created_at || 0).getTime();
          const ty = new Date(y.created_at || 0).getTime();
          if (tx !== ty) return tx - ty;
          return String(x.id).localeCompare(String(y.id));
        });
        list.forEach((row, idx) => {
          listingUploadOrderById[String(row.id)] = idx + 1;
        });
      }
    }

    const otherRefs = [...new Set(
      (convs || []).flatMap(c =>
        (participantsByConv[c.id] || [])
          .map(p => (p.user_id != null ? String(p.user_id).trim() : ''))
          .filter((ref) => ref && !isSelfRef(ref)),
      )
    )];
    let displayByRef = {};
    if (otherRefs.length > 0) {
      const emailRefs = otherRefs.filter((r) => String(r).includes('@'));
      const idRefs = otherRefs.filter(
        (r) => !String(r).includes('@') && CHAT_UUID_RE.test(String(r)),
      );
      let subs = [];
      if (emailRefs.length > 0) {
        const orFilter = emailRefs.map(e => `email.ilike.${e}`).join(',');
        const { data: subsByEmail } = await supabase
          .from('subscriptions')
          .select(
            'id, email, name, contact_person_name, subscription_type, business_name, broker_office_name, profile_picture_url, company_logo_url',
          )
          .or(orFilter);
        subs.push(...(subsByEmail || []));
      }
      if (idRefs.length > 0) {
        const { data: subsById } = await supabase
          .from('subscriptions')
          .select(
            'id, email, name, contact_person_name, subscription_type, business_name, broker_office_name, profile_picture_url, company_logo_url',
          )
          .in('id', idRefs);
        subs.push(...(subsById || []));
      }
      (subs || []).forEach(s => {
        const e = normEmail(s.email);
        const type = (s.subscription_type || '').toLowerCase();
        let name = null;
        if (isCompanyLikeSubscriptionType(type)) name = s.business_name || s.name || s.contact_person_name || null;
        else if (type === 'broker') name = s.broker_office_name || s.name || s.contact_person_name || null;
        else if (type === 'professional') name = s.name || s.business_name || s.contact_person_name || null;
        else name = s.name || s.contact_person_name || s.business_name || null;
        const pic =
          asPublicImageUrl(
            s.profile_picture_url ||
            (isCompanyLikeSubscriptionType(type) ? s.company_logo_url : null) ||
            null,
          ) ||
          null;
        if (e && otherRefs.some((r) => normEmail(r) === e)) {
          displayByRef[e] = {
            name: name || null,
            profile_picture_url: pic,
            subscription_type: type || null,
          };
        }
        if (s.id) {
          const idKey = String(s.id).toLowerCase();
          if (otherRefs.some((r) => String(r).trim().toLowerCase() === idKey)) {
            displayByRef[idKey] = {
              name: name || null,
              profile_picture_url: pic,
              subscription_type: type || null,
            };
          }
        }
      });
      (allParticipants || []).forEach(p => {
        const e = normEmail(p.user_id);
        if (!e) return;
        const pName =
          p.display_name != null && String(p.display_name).trim()
            ? String(p.display_name).trim()
            : null;
        const pPic =
          p.profile_picture_url != null && String(p.profile_picture_url).trim()
            ? asPublicImageUrl(String(p.profile_picture_url).trim())
            : null;
        const existing = displayByRef[e];
        if (!existing) {
          if (pName || pPic) {
            displayByRef[e] = {
              name: pName,
              profile_picture_url: pPic,
              subscription_type: null,
            };
          }
          return;
        }
        if (!existing.profile_picture_url && pPic) {
          displayByRef[e] = {...existing, profile_picture_url: pPic};
        }
        if (!existing.name && pName) {
          displayByRef[e] = {...displayByRef[e], name: pName};
        }
      });
    }

    const conversations = await Promise.all((convs || []).map(async (c) => {
      const participants = participantsByConv[c.id] || [];
      const isGroup = (c.type === 'group') || participants.length > 2;
      if (isGroup) {
        const last = lastByConv[c.id];
        let preview = '';
        if (last) {
          preview = chatPreviewFromLastMessage(last).preview;
        }
        const lastLid =
          last?.listing_id != null && String(last.listing_id).trim() !== '' ? last.listing_id : null;
        const listingId = lastLid || latestListingIdByConv[c.id]?.listing_id || null;
        const adRow = listingId ? adsByListingId[String(listingId)] : null;
        const catNum = adRow?.category != null ? Number(adRow.category) : NaN;
        const listingCategoryLabel = !Number.isNaN(catNum) ? (CHAT_LISTING_CATEGORY_LABELS[catNum] || null) : null;
        const listingDisplayNumber =
          listingId != null ? listingUploadOrderById[String(listingId)] ?? null : null;
        const gTitle = (c.title && String(c.title).trim()) || 'קבוצה';
        const gPic = c.group_image_url != null && String(c.group_image_url).trim() ? String(c.group_image_url).trim() : null;
        const participantPicCandidates = participants
          .map((p) =>
            p?.profile_picture_url != null && String(p.profile_picture_url).trim()
              ? String(p.profile_picture_url).trim()
              : null,
          )
          .filter(Boolean);
        const isPlaceholderPic = (v) => {
          const low = String(v || '').trim().toLowerCase();
          if (!low) return true;
          return (
            low.includes('/assets/assets/image-copy-10.png') ||
            low.endsWith('/image-copy-10.png') ||
            low === 'image-copy-10.png'
          );
        };
        const participantPicFreq = new Map();
        for (const u of participantPicCandidates) {
          if (isPlaceholderPic(u)) continue;
          participantPicFreq.set(u, (participantPicFreq.get(u) || 0) + 1);
        }
        const participantGroupPic =
          [...participantPicFreq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
        const groupProfileImageUrl = asPublicImageUrl(
          gPic || participantGroupPic,
        );
        const lastFromMe = last ? isSelfRef(last.sender_id) : false;
        const peerReadAt = peerLastReadAtFromParticipants(participants, selfRefs);
        const lastMessageRead =
          lastFromMe && messageIsReadByPeer(last?.created_at, peerReadAt);
        return {
          id: c.id,
          isGroup: true,
          otherUserEmail: null,
          name: gTitle,
          profileImageUrl: groupProfileImageUrl,
          preview,
          time: last ? new Date(last.created_at).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' }) : '',
          lastMessageAt: last?.created_at || c.last_message_at || null,
          lastMessageFromMe: lastFromMe,
          lastMessageRead,
          listingId,
          listingDisplayNumber,
          listingCategoryLabel,
          exclusiveOfferStatus: null,
          unreadCount: unreadByConvId[c.id] || 0,
        };
      }
      const other =
        participants.find((p) => !isSelfRef(p.user_id)) ||
        participants.find((p) => p.user_id != null);
      const otherRefRaw = other?.user_id != null ? String(other.user_id).trim() : null;
      const otherRefNorm = otherRefRaw ? normEmail(otherRefRaw) : null;
      const otherRefLower = otherRefRaw ? String(otherRefRaw).toLowerCase() : null;
      const otherEmail = otherRefNorm || otherRefLower || null;
      const display =
        (otherRefNorm && displayByRef[otherRefNorm]) ||
        (otherRefLower && displayByRef[otherRefLower]) ||
        {};
      const name = display?.name || (other && other.display_name) || 'משתמש';
      const profileImageUrl = asPublicImageUrl(
        display?.profile_picture_url || (other && other.profile_picture_url) || null,
      );
      const subscriptionType =
        display?.subscription_type != null && String(display.subscription_type).trim()
          ? String(display.subscription_type).trim().toLowerCase()
          : null;
      const last = lastByConv[c.id];
      let preview = '';
      if (last) {
        preview = chatPreviewFromLastMessage(last).preview;
      }
      const lastLid =
        last?.listing_id != null && String(last.listing_id).trim() !== '' ? last.listing_id : null;
      const listingId = lastLid || latestListingIdByConv[c.id]?.listing_id || null;
      const adRow = listingId ? adsByListingId[String(listingId)] : null;
      const catNum = adRow?.category != null ? Number(adRow.category) : NaN;
      const listingCategoryLabel = !Number.isNaN(catNum) ? (CHAT_LISTING_CATEGORY_LABELS[catNum] || null) : null;
      const listingDisplayNumber =
        listingId != null ? listingUploadOrderById[String(listingId)] ?? null : null;
      const lastFromMe = last ? isSelfRef(last.sender_id) : false;
      const peerReadAt = peerLastReadAtFromParticipants(participants, selfRefs);
      const lastMessageRead =
        lastFromMe && messageIsReadByPeer(last?.created_at, peerReadAt);
      return {
        id: c.id,
        isGroup: false,
        otherUserEmail: otherEmail,
        name,
        profileImageUrl,
        subscriptionType,
        subscription_type: subscriptionType,
        preview,
        time: last ? new Date(last.created_at).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' }) : '',
        lastMessageAt: last?.created_at || c.last_message_at || null,
        lastMessageFromMe: lastFromMe,
        lastMessageRead,
        listingId,
        listingDisplayNumber,
        listingCategoryLabel,
        exclusiveOfferStatus: offerStatusByConvId[c.id] || null,
        exclusiveOfferKind: offerKindByConvId[c.id] || null,
        unreadCount: unreadByConvId[c.id] || 0,
      };
    }));

    const byOther = {};
    conversations.forEach(conv => {
      const oid = conv.isGroup ? String(conv.id) : (conv.otherUserEmail || conv.id);
      const existing = byOther[oid];
      if (!existing || (conv.lastMessageAt && (!existing.lastMessageAt || new Date(conv.lastMessageAt) > new Date(existing.lastMessageAt)))) {
        byOther[oid] = conv;
      }
    });
    const blockedRefs = await accountSafety.blockedRefsFor(userEmail);
    res.json({
      success: true,
      conversations: Object.values(byOther).filter(
        conv =>
          conv.isGroup ||
          !blockedRefs.has(String(conv.otherUserEmail || '').trim().toLowerCase()),
      ),
    });
  } catch (err) {
    console.error('GET /api/chat/conversations:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// DELETE /api/chat/conversations - body: user_email, other_user_email.
// Deletes a 1-on-1 (direct) conversation between the two users, including its
// messages, participants, and any exclusive offer. Group conversations are
// rejected (use group management to leave/remove instead).
app.delete('/api/chat/conversations', async (req, res) => {
  try {
    const userEmail = normEmail(req.body.user_email || req.query.user_email);
    const otherEmail = normEmail(
      req.body.other_user_email || req.query.other_user_email,
    );
    if (!userEmail || !otherEmail) {
      return res
        .status(400)
        .json({ success: false, error: 'user_email and other_user_email required' });
    }

    // Find conversations the requesting user participates in.
    const { data: myParts } = await supabase
      .from('chat_participants')
      .select('conversation_id')
      .eq('user_id', userEmail);
    const myConvIds = [...new Set((myParts || []).map(p => p.conversation_id))];
    if (myConvIds.length === 0) {
      return res.status(404).json({ success: false, error: 'Conversation not found' });
    }

    // Of those, the ones the other user is also in.
    const { data: otherIn } = await supabase
      .from('chat_participants')
      .select('conversation_id')
      .eq('user_id', otherEmail)
      .in('conversation_id', myConvIds);
    const sharedConvIds = [...new Set((otherIn || []).map(p => p.conversation_id))];
    if (sharedConvIds.length === 0) {
      return res.status(404).json({ success: false, error: 'Conversation not found' });
    }

    // Keep only true direct (non-group) conversations with exactly these 2 members.
    const { data: convRows } = await supabase
      .from('chat_conversations')
      .select('id, type')
      .in('id', sharedConvIds);
    const typeById = {};
    (convRows || []).forEach(c => {
      typeById[c.id] = String(c.type || '').trim().toLowerCase();
    });

    const directConvIds = [];
    for (const convId of sharedConvIds) {
      if (typeById[convId] === 'group') continue;
      const { data: parts } = await supabase
        .from('chat_participants')
        .select('user_id')
        .eq('conversation_id', convId);
      const emails = (parts || []).map(p => normEmail(p.user_id));
      if (
        emails.length === 2 &&
        emails.includes(userEmail) &&
        emails.includes(otherEmail)
      ) {
        directConvIds.push(convId);
      }
    }

    if (directConvIds.length === 0) {
      return res
        .status(403)
        .json({ success: false, error: 'Only direct chats can be deleted this way' });
    }

    // Delete dependent rows first, then the conversations themselves.
    await supabase.from('chat_messages').delete().in('conversation_id', directConvIds);
    const eoDel = await supabase
      .from('chat_exclusive_offers')
      .delete()
      .in('conversation_id', directConvIds);
    if (eoDel.error && !isMissingExclusiveOfferTableError(eoDel.error)) {
      console.warn('DELETE /api/chat/conversations exclusive offers:', eoDel.error.message);
    }
    await supabase.from('chat_participants').delete().in('conversation_id', directConvIds);
    const { error: convDelErr } = await supabase
      .from('chat_conversations')
      .delete()
      .in('id', directConvIds);
    if (convDelErr) {
      console.error('DELETE /api/chat/conversations conv:', convDelErr.message);
      return res.status(500).json({ success: false, error: convDelErr.message });
    }

    res.json({ success: true, deleted: directConvIds.length });
  } catch (err) {
    console.error('DELETE /api/chat/conversations:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Resolve avatar URL (public/signed) to help web clients load mixed storage paths reliably.
app.get('/api/chat/avatar-url', async (req, res) => {
  try {
    const src = req.query.src != null ? String(req.query.src).trim() : '';
    if (!src) return res.status(400).json({ success: false, error: 'src required' });
    let resolved = asPublicImageUrl(src);
    const bp = extractBucketAndPath(src) || extractBucketAndPath(resolved);
    let signedUrl = null;
    if (bp && bp.bucket && bp.path) {
      try {
        const { data, error } = await supabase.storage.from(bp.bucket).createSignedUrl(bp.path, 60 * 60);
        if (!error && data?.signedUrl && String(data.signedUrl).trim()) {
          signedUrl = String(data.signedUrl).trim();
          resolved = signedUrl;
        }
      } catch (_) { /* ignore and keep resolved */ }
    }
    console.log('[chat-avatar-url] resolve', {
      src,
      bucket: bp?.bucket || null,
      path: bp?.path || null,
      resolved,
    });
    if (!resolved) return res.status(404).json({ success: false, error: 'avatar not found' });
    const allowedHost = getSupabaseHost();
    if (/^https?:\/\//i.test(resolved) && allowedHost) {
      try {
        const u = new URL(resolved);
        if (String(u.host || '').toLowerCase() !== allowedHost) {
          return res.status(400).json({ success: false, error: 'unsupported host' });
        }
      } catch (_) { /* ignore */ }
    }
    // Prefer same-origin streaming for web clients (avoids cross-origin/public-bucket issues).
    if (bp && bp.bucket && bp.path) {
      try {
        const { data, error } = await supabase.storage.from(bp.bucket).download(bp.path);
        if (!error && data) {
          const ab = await data.arrayBuffer();
          const buf = Buffer.from(ab);
          const contentType =
            (typeof data.type === 'string' && data.type.trim()) ||
            'application/octet-stream';
          res.setHeader('Content-Type', contentType);
          res.setHeader('Cache-Control', 'public, max-age=300');
          return res.status(200).send(buf);
        }
      } catch (_) { /* ignore and fallback */ }
    }

    // If signed/public URL exists, fetch and stream it (still same-origin to browser).
    const upstream = signedUrl || resolved;
    if (/^https?:\/\//i.test(upstream)) {
      try {
        const r = await fetch(upstream);
        if (r.ok) {
          const ab = await r.arrayBuffer();
          const buf = Buffer.from(ab);
          const ct = r.headers.get('content-type') || 'application/octet-stream';
          res.setHeader('Content-Type', ct);
          res.setHeader('Cache-Control', 'public, max-age=300');
          return res.status(200).send(buf);
        }
      } catch (_) { /* fallback redirect */ }
    }

    return res.redirect(302, upstream);
  } catch (err) {
    console.error('GET /api/chat/avatar-url:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/chat/participant-display?user_email=...
app.get('/api/chat/participant-display', async (req, res) => {
  try {
    const userRefRaw = req.query.user_ref != null ? String(req.query.user_ref).trim() : '';
    const userEmail = normEmail(req.query.user_email || userRefRaw);
    const userRef = userRefRaw ? userRefRaw.toLowerCase() : userEmail;
    if (!userRef) {
      return res
        .status(400)
        .json({success: false, error: 'user_ref or user_email required'});
    }

    const pickSubscriptionPhone = (row) => {
      if (!row) return null;
      const cands = [row.phone, row.mobile_phone, row.office_phone];
      for (const p of cands) {
        if (p != null && String(p).trim() !== '') return String(p).trim();
      }
      return null;
    };

    let sub = null;
    if (userRef.includes('@')) {
      const byEmail = await supabase
        .from('subscriptions')
        .select(
          'name, contact_person_name, subscription_type, business_name, broker_office_name, profile_picture_url, company_logo_url, phone, mobile_phone, office_phone, block_exclusive_offers, block_collab_offers',
        )
        .ilike('email', userRef)
        .maybeSingle();
      if (byEmail.error && isMissingBlockOffersColumnError(byEmail.error)) {
        const fallback = await supabase
        .from('subscriptions')
        .select(
          'name, contact_person_name, subscription_type, business_name, broker_office_name, profile_picture_url, company_logo_url, phone, mobile_phone, office_phone',
        )
        .ilike('email', userRef)
        .maybeSingle();
        sub = fallback.data || null;
      } else {
      sub = byEmail.data || null;
      }
    } else if (CHAT_UUID_RE.test(userRef)) {
      const byId = await supabase
        .from('subscriptions')
        .select(
          'name, contact_person_name, subscription_type, business_name, broker_office_name, profile_picture_url, company_logo_url, phone, mobile_phone, office_phone, block_exclusive_offers, block_collab_offers',
        )
        .eq('id', userRef)
        .maybeSingle();
      if (byId.error && isMissingBlockOffersColumnError(byId.error)) {
        const fallback = await supabase
        .from('subscriptions')
        .select(
          'name, contact_person_name, subscription_type, business_name, broker_office_name, profile_picture_url, company_logo_url, phone, mobile_phone, office_phone',
        )
        .eq('id', userRef)
        .maybeSingle();
        sub = fallback.data || null;
      } else {
      sub = byId.data || null;
      }
    }
    if (sub) {
      const type = (sub.subscription_type || '').toLowerCase();
      let displayName = null;
      if (isCompanyLikeSubscriptionType(type)) displayName = sub.business_name || sub.name || sub.contact_person_name || null;
      else if (type === 'broker') displayName = sub.broker_office_name || sub.name || sub.contact_person_name || null;
      else if (type === 'professional') displayName = sub.name || sub.business_name || sub.contact_person_name || null;
      else displayName = sub.name || sub.contact_person_name || sub.business_name || null;
      const profilePic = sub.profile_picture_url || (isCompanyLikeSubscriptionType(type) ? sub.company_logo_url : null) || null;
      const profileImageUrl = asPublicImageUrl(profilePic);
      const phone = pickSubscriptionPhone(sub);
      return res.json({
        success: true,
        name: displayName || null,
        profileImageUrl: profileImageUrl || null,
        phone: phone || null,
        subscription_type: type || null,
        block_exclusive_offers: sub.block_exclusive_offers === true,
        block_collab_offers: sub.block_collab_offers === true,
      });
    }

    const participantRef = userRef.includes('@') ? userEmail : userRef;
    const { data: participantRows } = await supabase
      .from('chat_participants')
      .select('display_name, profile_picture_url')
      .eq('user_id', participantRef)
      .limit(1);
    const row = participantRows && participantRows[0];
    if (row && (row.display_name || row.profile_picture_url)) {
      const profileImageUrl = asPublicImageUrl(row.profile_picture_url || null);
      return res.json({
        success: true,
        name: row.display_name || null,
        profileImageUrl: profileImageUrl || null,
      });
    }
    res.json({ success: true, name: null, profileImageUrl: null });
  } catch (err) {
    console.error('GET /api/chat/participant-display:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/chat/messages?user_email=...&other_user_email=... OR conversation_id=...
app.get('/api/chat/messages', async (req, res) => {
  try {
    const myEmail = normEmail(req.query.user_email);
    const convIdParam =
      req.query.conversation_id != null
        ? String(req.query.conversation_id).trim()
        : '';
    const otherRefRaw =
      req.query.other_user_email != null
        ? String(req.query.other_user_email).trim().toLowerCase()
        : '';
    if (!myEmail) {
      return res.status(400).json({ success: false, error: 'user_email required' });
    }
    if (!convIdParam && !otherRefRaw) {
      return res.status(400).json({
        success: false,
        error: 'other_user_email or conversation_id required',
      });
    }

    let sharedConvId = convIdParam || null;

    if (sharedConvId) {
      const allowed = await userCanAccessConversation(myEmail, sharedConvId);
      if (!allowed) {
        return res.status(403).json({ success: false, error: 'Not a participant' });
      }
    } else {
      const otherRef = otherRefRaw;
      const [{ data: myParts }, { data: otherParts }] = await Promise.all([
        supabase.from('chat_participants').select('conversation_id').eq('user_id', myEmail),
        supabase.from('chat_participants').select('conversation_id').eq('user_id', otherRef),
      ]);
      const myConvIds = new Set((myParts || []).map((p) => p.conversation_id));
    const sharedConvIds = (otherParts || [])
        .map((p) => p.conversation_id)
        .filter((id) => myConvIds.has(id));
    if (sharedConvIds.length > 0) {
      if (sharedConvIds.length === 1) {
        sharedConvId = sharedConvIds[0];
      } else {
        const { data: latestRows } = await supabase
          .from('chat_messages')
          .select('conversation_id, created_at')
          .in('conversation_id', sharedConvIds)
          .order('created_at', { ascending: false })
          .limit(1);
        if (latestRows && latestRows.length > 0) {
          sharedConvId = latestRows[0].conversation_id;
        } else {
          const { data: convRows } = await supabase
            .from('chat_conversations')
            .select('id, last_message_at')
            .in('id', sharedConvIds)
            .order('last_message_at', { ascending: false, nullsFirst: false })
            .limit(1);
            sharedConvId =
              convRows && convRows[0] ? convRows[0].id : sharedConvIds[0];
        }
      }
    }

    if (!sharedConvId && (otherParts || []).length > 0) {
      const convId = (otherParts || [])[0].conversation_id;
        const { data: parts } = await supabase
          .from('chat_participants')
          .select('user_id')
          .eq('conversation_id', convId);
      if ((parts || []).length === 1) {
          await supabase
            .from('chat_participants')
            .insert({ conversation_id: convId, user_id: myEmail });
        sharedConvId = convId;
        }
      }
    }

    if (!sharedConvId) return res.json({ success: true, messages: [] });

    const selfRefs = await chatSelfRefsForEmail(myEmail);
    markChatConversationRead(myEmail, sharedConvId, selfRefs);
    const peerLastReadAt = await loadPeerLastReadAt(sharedConvId, selfRefs);

    let peerOfferBlocks = null;
    if (otherRefRaw) {
      const blocks = await loadReceiverOfferBlocks(otherRefRaw);
      peerOfferBlocks = {
        blockExclusiveOffers: blocks.blockExclusive,
        blockCollabOffers: blocks.blockCollab,
      };
    }

    let list;
    let exclusiveOfferOut = null;
    try {
      const [messages, eoRes] = await Promise.all([
        loadChatMessagesForConversation(sharedConvId, myEmail, { peerLastReadAt }),
        supabase
          .from('chat_exclusive_offers')
          .select('*')
          .eq('conversation_id', sharedConvId)
          .maybeSingle(),
      ]);
      list = messages;
    if (!eoRes.error && eoRes.data) {
        const kindRaw = String(eoRes.data.offer_kind || '')
          .trim()
          .toLowerCase();
      exclusiveOfferOut = {
        conversationId: sharedConvId,
        status: eoRes.data.status,
        brokerEmail: normEmail(eoRes.data.broker_email),
        ownerEmail: normEmail(eoRes.data.owner_email),
        monthsCommitted:
            eoRes.data.months_committed != null
              ? Number(eoRes.data.months_committed)
              : null,
          listingId:
            eoRes.data.listing_id != null ? String(eoRes.data.listing_id) : null,
          offerKind: kindRaw === 'collab' ? 'collab' : 'exclusive',
      };
    } else if (eoRes.error && !isMissingExclusiveOfferTableError(eoRes.error)) {
      console.warn('GET /api/chat/messages exclusive offer:', eoRes.error.message);
      }
    } catch (loadErr) {
      console.error('GET /api/chat/messages:', loadErr?.message || loadErr);
      return res.status(500).json({
        success: false,
        error: loadErr?.message || 'Unable to load chat messages',
      });
    }

    res.json({
      success: true,
      messages: list,
      conversation_id: sharedConvId,
      exclusiveOffer: exclusiveOfferOut,
      peerOfferBlocks,
      peerLastReadAt,
    });
  } catch (err) {
    console.error('GET /api/chat/messages:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/chat/exclusive-offer/respond — owner accepts or rejects (body: user_email, conversation_id, accept)
app.post('/api/chat/exclusive-offer/respond', async (req, res) => {
  try {
    const userEmail = normEmail(req.body.user_email);
    const convId = req.body.conversation_id != null ? String(req.body.conversation_id).trim() : '';
    const accept =
      req.body.accept === true ||
      req.body.accept === 'true' ||
      req.body.accept === 1 ||
      req.body.accept === '1';

    if (!userEmail || !convId) {
      return res.status(400).json({ success: false, error: 'user_email and conversation_id required' });
    }

    const { data: row, error: selErr } = await supabase
      .from('chat_exclusive_offers')
      .select('*')
      .eq('conversation_id', convId)
      .maybeSingle();
    if (selErr && !isMissingExclusiveOfferTableError(selErr)) {
      return res.status(500).json({ success: false, error: selErr.message });
    }
    if (!row) {
      return res.status(404).json({ success: false, error: 'לא נמצאה הצעת בלעדיות' });
    }
    if (normEmail(row.owner_email) !== userEmail) {
      return res.status(403).json({ success: false, error: 'רק בעל הנכס יכול לאשר או לדחות' });
    }

    const st = String(row.status || '').trim().toLowerCase();
    let nextStatus;

    if (accept) {
      if (st === 'accepted') {
        return res.json({ success: true, status: 'accepted' });
      }
      if (st !== 'pending' && st !== 'rejected') {
        return res.status(400).json({ success: false, error: 'לא ניתן לאשר במצב הנוכחי' });
      }
      nextStatus = 'accepted';
    } else {
      if (st === 'rejected') {
        return res.json({ success: true, status: 'rejected' });
      }
      if (st !== 'pending' && st !== 'accepted') {
        return res.status(400).json({ success: false, error: 'לא ניתן לדחות במצב הנוכחי' });
      }
      nextStatus = 'rejected';
    }

    const { error: upErr } = await supabase
      .from('chat_exclusive_offers')
      .update({ status: nextStatus, updated_at: new Date().toISOString() })
      .eq('conversation_id', convId);
    if (upErr) {
      if (isMissingExclusiveOfferTableError(upErr)) {
        return res.status(500).json({
          success: false,
          error: 'טבלת הצעות בלעדיות חסרה — הרץ migration-chat-exclusive-offer.sql',
        });
      }
      return res.status(500).json({ success: false, error: upErr.message });
    }

    res.json({ success: true, status: nextStatus });
  } catch (err) {
    console.error('POST /api/chat/exclusive-offer/respond:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// DELETE /api/chat/messages/:id - body/query: user_email. Only the sender may
// delete their own message (direct or group; both live in chat_messages).
app.delete('/api/chat/messages/:id', async (req, res) => {
  try {
    const messageId = req.params.id != null ? String(req.params.id).trim() : '';
    const userEmail = normEmail(req.body.user_email || req.query.user_email);
    if (!messageId) {
      return res.status(400).json({ success: false, error: 'message id required' });
    }
    if (!userEmail) {
      return res.status(400).json({ success: false, error: 'user_email required' });
    }

    const { data: row, error: findErr } = await supabase
      .from('chat_messages')
      .select('id, sender_id')
      .eq('id', messageId)
      .maybeSingle();
    if (findErr) {
      console.error('DELETE /api/chat/messages find:', findErr.message);
      return res.status(500).json({ success: false, error: findErr.message });
    }
    if (!row) {
      return res.status(404).json({ success: false, error: 'Message not found' });
    }
    if (normEmail(row.sender_id) !== userEmail) {
      return res.status(403).json({ success: false, error: 'You can only delete your own messages' });
    }

    const { error: delErr } = await supabase
      .from('chat_messages')
      .delete()
      .eq('id', messageId);
    if (delErr) {
      console.error('DELETE /api/chat/messages delete:', delErr.message);
      return res.status(500).json({ success: false, error: delErr.message });
    }

    res.json({ success: true, id: messageId });
  } catch (err) {
    console.error('DELETE /api/chat/messages:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/chat/messages - body: sender_email, receiver_email, body (optional if media); optional media_type, media_url
app.post('/api/chat/messages', async (req, res) => {
  try {
    const senderEmail = normEmail(req.body.sender_email || req.query.sender_email);
    const receiverEmail = normEmail(req.body.receiver_email || req.query.receiver_email);
    const bodyRaw = req.body.body != null ? String(req.body.body).trim() : '';
    const body = bodyRaw;
    const mediaTypeRaw = req.body.media_type != null ? String(req.body.media_type).trim().toLowerCase() : '';
    const mediaUrlRaw = req.body.media_url != null ? String(req.body.media_url).trim() : '';
    const mediaType = normalizeChatMediaType(mediaTypeRaw);
    const mediaUrl = mediaUrlRaw;
    const receiverDisplayName = req.body.receiver_display_name != null ? String(req.body.receiver_display_name).trim() || null : null;
    const receiverProfilePictureUrl = req.body.receiver_profile_picture_url != null ? String(req.body.receiver_profile_picture_url).trim() || null : null;
    const senderDisplayName = req.body.sender_display_name != null ? String(req.body.sender_display_name).trim() || null : null;
    const senderProfilePictureUrl = req.body.sender_profile_picture_url != null ? String(req.body.sender_profile_picture_url).trim() || null : null;
    const listingIdRaw = req.body.listing_id != null ? String(req.body.listing_id).trim() : '';
    const listingIdForMessage =
      listingIdRaw && CHAT_LISTING_ID_UUID_RE.test(listingIdRaw) ? listingIdRaw : null;
    const listingShareToStore =
      req.body.listing_share === true ||
      req.body.listing_share === 'true' ||
      req.body.listing_share === 1 ||
      req.body.listing_share === '1';

    if (!senderEmail || !receiverEmail) {
      return res.status(400).json({ success: false, error: 'sender_email and receiver_email required' });
    }
    if (!body && !mediaUrl) {
      return res.status(400).json({ success: false, error: 'body or media_url required' });
    }
    if (mediaUrl && !mediaType) {
      return res.status(400).json({ success: false, error: 'media_type must be image, audio, file, or video when media_url is set' });
    }
    if (mediaType && !mediaUrl) {
      return res.status(400).json({ success: false, error: 'media_url required when media_type is set' });
    }
    if (await accountSafety.isBlockedBetween(senderEmail, receiverEmail)) {
      return res.status(403).json({
        success: false,
        code: 'USER_BLOCKED',
        error: 'לא ניתן לשלוח הודעה למשתמש זה',
      });
    }

    const offerKind = chatOfferKindFromBody(body);
    if (offerKind) {
      if (!listingIdForMessage) {
        return res.status(400).json({
          success: false,
          error: 'ניתן לשלוח הצעה רק מצ׳אט שנפתח ממודעה',
        });
      }
      const blockedMsg = await assertReceiverAllowsOffer(receiverEmail, offerKind);
      if (blockedMsg) {
        return res.status(403).json({ success: false, error: blockedMsg });
      }

      // Listing owner cannot send exclusivity / collab offers on their own ad.
      const { data: offerAd } = await supabase
        .from('ads')
        .select('id, subscription_id, owner_id, email, creator_email')
        .eq('id', listingIdForMessage)
        .maybeSingle();
      if (offerAd) {
        const ownerSub = String(
          offerAd.subscription_id || offerAd.owner_id || '',
        )
          .trim()
          .toLowerCase();
        const ownerEmail = normEmail(
          offerAd.creator_email || offerAd.email || '',
        );
        const { data: senderSub } = await supabase
          .from('subscriptions')
          .select('id, email, subscription_type')
          .ilike('email', senderEmail)
          .limit(5);
        let senderRows = Array.isArray(senderSub) ? senderSub : [];
        if (senderRows.length === 0) {
          const { data: byId } = await supabase
            .from('subscriptions')
            .select('id, email, subscription_type')
            .eq('id', senderEmail)
            .limit(1);
          senderRows = Array.isArray(byId) ? byId : [];
        }
        const senderIsOwner = senderRows.some(s => {
          const sid = String(s?.id || '')
            .trim()
            .toLowerCase();
          const sem = normEmail(s?.email || '');
          return (
            (ownerSub && sid && sid === ownerSub) ||
            (ownerEmail && sem && sem === ownerEmail)
          );
        });
        if (senderIsOwner || (ownerEmail && senderEmail === ownerEmail)) {
          return res.status(403).json({
            success: false,
            error: 'בעל המודעה לא יכול לשלוח הצעת שת״פ / בלעדיות',
          });
        }

        // Companies are outside exclusivity and collab offers.
        if (offerKind === 'collab' || offerKind === 'exclusive') {
          const senderType = String(
            senderRows.find(s => normEmail(s?.email) === senderEmail)
              ?.subscription_type ||
              senderRows[0]?.subscription_type ||
              '',
          )
            .trim()
            .toLowerCase();
          const { data: receiverByEmail } = await supabase
            .from('subscriptions')
            .select('id, email, subscription_type')
            .ilike('email', receiverEmail)
            .limit(5);
          let receiverRows = Array.isArray(receiverByEmail)
            ? receiverByEmail
            : [];
          if (receiverRows.length === 0) {
            const { data: byId } = await supabase
              .from('subscriptions')
              .select('id, email, subscription_type')
              .eq('id', receiverEmail)
              .limit(1);
            receiverRows = Array.isArray(byId) ? byId : [];
          }
          const receiverType = String(
            receiverRows.find(s => normEmail(s?.email) === receiverEmail)
              ?.subscription_type ||
              receiverRows[0]?.subscription_type ||
              '',
          )
            .trim()
            .toLowerCase();
          if (senderType === 'company' || receiverType === 'company') {
            return res.status(403).json({
              success: false,
              error: 'הצעות שת״פ ובלעדיות לא זמינות לחשבון חברה',
            });
          }
          if (
            offerKind === 'collab' &&
            isCompanyLikeSubscriptionType(senderType) &&
            receiverType === 'broker'
          ) {
            return res.status(403).json({
              success: false,
              error: 'חברה לא יכולה לשלוח הצעת שת״פ למתווך',
            });
          }
        }
      }
    }

    let convId = null;
    const { data: senderConvs } = await supabase.from('chat_participants').select('conversation_id').eq('user_id', senderEmail);
    const senderConvIds = (senderConvs || []).map(p => p.conversation_id);
    if (senderConvIds.length > 0) {
      const { data: otherIn } = await supabase.from('chat_participants').select('conversation_id').eq('user_id', receiverEmail).in('conversation_id', senderConvIds);
      const candidateConvIds = [];
      for (const r of otherIn || []) {
        const { data: parts } = await supabase.from('chat_participants').select('user_id').eq('conversation_id', r.conversation_id);
        const emails = (parts || []).map(p => normEmail(p.user_id));
        if (emails.length === 2 && emails.includes(senderEmail) && emails.includes(receiverEmail)) {
          candidateConvIds.push(r.conversation_id);
        }
      }
      if (candidateConvIds.length === 1) {
        convId = candidateConvIds[0];
      } else if (candidateConvIds.length > 1) {
        // Prefer the conversation with the most recent activity to avoid splitting threads.
        const { data: latestRows } = await supabase
          .from('chat_messages')
          .select('conversation_id, created_at')
          .in('conversation_id', candidateConvIds)
          .order('created_at', { ascending: false })
          .limit(1);
        if (latestRows && latestRows.length > 0) {
          convId = latestRows[0].conversation_id;
        } else {
          const { data: convRows } = await supabase
            .from('chat_conversations')
            .select('id, last_message_at')
            .in('id', candidateConvIds)
            .order('last_message_at', { ascending: false, nullsFirst: false })
            .limit(1);
          convId = convRows && convRows[0] ? convRows[0].id : candidateConvIds[0];
        }
      }
    }
    if (!convId) {
      const { data: newConv, error: newConvErr } = await supabase.from('chat_conversations').insert({ type: 'direct' }).select('id').single();
      if (newConvErr || !newConv?.id) return res.status(500).json({ success: false, error: 'Failed to create conversation' });
      convId = newConv.id;
      const { error: insertErr } = await supabase.from('chat_participants').insert([
        { conversation_id: convId, user_id: senderEmail },
        { conversation_id: convId, user_id: receiverEmail },
      ]);
      if (insertErr) return res.status(500).json({ success: false, error: insertErr.message });
      if (receiverDisplayName != null || receiverProfilePictureUrl != null) {
        const u = {};
        if (receiverDisplayName != null) u.display_name = receiverDisplayName;
        if (receiverProfilePictureUrl != null) u.profile_picture_url = receiverProfilePictureUrl;
        if (Object.keys(u).length > 0) await supabase.from('chat_participants').update(u).eq('conversation_id', convId).eq('user_id', receiverEmail);
      }
      if (senderDisplayName != null || senderProfilePictureUrl != null) {
        const u = {};
        if (senderDisplayName != null) u.display_name = senderDisplayName;
        if (senderProfilePictureUrl != null) u.profile_picture_url = senderProfilePictureUrl;
        if (Object.keys(u).length > 0) await supabase.from('chat_participants').update(u).eq('conversation_id', convId).eq('user_id', senderEmail);
      }
    } else {
      if (receiverDisplayName != null || receiverProfilePictureUrl != null) {
        const u = {};
        if (receiverDisplayName != null) u.display_name = receiverDisplayName;
        if (receiverProfilePictureUrl != null) u.profile_picture_url = receiverProfilePictureUrl;
        if (Object.keys(u).length > 0) await supabase.from('chat_participants').update(u).eq('conversation_id', convId).eq('user_id', receiverEmail);
      }
      if (senderDisplayName != null || senderProfilePictureUrl != null) {
        const u = {};
        if (senderDisplayName != null) u.display_name = senderDisplayName;
        if (senderProfilePictureUrl != null) u.profile_picture_url = senderProfilePictureUrl;
        if (Object.keys(u).length > 0) await supabase.from('chat_participants').update(u).eq('conversation_id', convId).eq('user_id', senderEmail);
      }
    }

    /**
     * Listing id on insert: for explicit feed shares (`listing_share`), trust client UUID so chat can render
     * the post card. For normal messages, only attach when the row exists in ads (badge / FK safety).
     */
    let listingToStore = null;
    if (listingIdForMessage) {
      if (listingShareToStore) {
        listingToStore = listingIdForMessage;
      } else {
        const { data: adRow } = await supabase
          .from('ads')
          .select('id')
          .eq('id', listingIdForMessage)
          .maybeSingle();
        if (adRow?.id) listingToStore = listingIdForMessage;
      }
    }

    /** DBs without migration-chat-media.sql lack media_*; without migration-chat-listing-share-flag.sql lack is_listing_share. */
    const directInsertSelectVariants = [
      'id, sender_id, body, created_at, media_type, media_url, listing_id, is_listing_share',
      'id, sender_id, body, created_at, listing_id, is_listing_share',
      'id, sender_id, body, created_at, media_type, media_url, listing_id',
      'id, sender_id, body, created_at, listing_id',
      'id, sender_id, body, created_at, media_type, media_url',
      'id, sender_id, body, created_at',
    ];
    const mkInsertPayload = (withMedia, withListing) => {
      const p = {
        conversation_id: convId,
        sender_id: senderEmail,
        receiver_id: receiverEmail,
        body: body || '',
      };
      if (withMedia && mediaType && mediaUrl) {
        p.media_type = mediaType;
        p.media_url = mediaUrl;
      }
      if (withListing && listingToStore) p.listing_id = listingToStore;
      if (listingShareToStore) p.is_listing_share = true;
      return p;
    };

    const mapDirectMessageResponse = (row, insertPayload) => ({
      id: row.id,
      senderId: row.sender_id,
      body: row.body,
      mediaType: row.media_type != null ? row.media_type : insertPayload.media_type || null,
      mediaUrl: row.media_url != null ? row.media_url : insertPayload.media_url || null,
      listingId:
        row.listing_id != null
          ? String(row.listing_id)
          : insertPayload.listing_id != null
            ? String(insertPayload.listing_id)
            : null,
      listingShare:
        row.is_listing_share === true ||
        insertPayload.is_listing_share === true,
      createdAt: row.created_at,
      isMe: true,
    });

    const insertAttempts = [
      [true, true],
      [true, false],
      [false, true],
      [false, false],
    ];
    let msg = null;
    let winningPayload = null;
    let insertErr = null;
    const triedKeys = new Set();
    outer: for (const [wm, wl] of insertAttempts) {
      const insertPayload = mkInsertPayload(wm, wl);
      const dedupeKey = JSON.stringify(insertPayload);
      if (triedKeys.has(dedupeKey)) continue;
      triedKeys.add(dedupeKey);
      const payloadHasMedia = !!(insertPayload.media_type && insertPayload.media_url);
      for (const sel of directInsertSelectVariants) {
        const attempt = await supabase
          .from('chat_messages')
          .insert(insertPayload)
          .select(sel)
          .single();
        if (!attempt.error) {
          msg = attempt.data;
          winningPayload = insertPayload;
          break outer;
        }
        insertErr = attempt.error;
        const em = String(attempt.error.message || '').toLowerCase();
        if (
          payloadHasMedia &&
          (em.includes('media_type') || em.includes('media_url'))
        ) {
          console.warn('[POST /api/chat/messages] insert attempt failed (no media columns?)', {
            withMedia: wm,
            withListing: wl,
            message: attempt.error.message,
          });
          continue outer;
        }
        if (!isMissingColumnError(attempt.error)) {
          console.warn('[POST /api/chat/messages] insert attempt failed', {
            withMedia: wm,
            withListing: wl,
            message: attempt.error.message,
          });
          continue outer;
        }
      }
    }

    if (!msg) {
      /** Last resort: try listing+share with media, then same without media columns (older DBs). */
      const rowBase = {
        conversation_id: convId,
        sender_id: senderEmail,
        receiver_id: receiverEmail,
        body: body || '',
      };
      const rowListingShare = { ...rowBase };
      if (listingShareToStore) rowListingShare.is_listing_share = true;
      if (listingToStore) rowListingShare.listing_id = listingToStore;

      const fallbackAttempts = [];
      if (mediaType && mediaUrl) {
        fallbackAttempts.push({
          ...rowListingShare,
          media_type: mediaType,
          media_url: mediaUrl,
        });
      }
      fallbackAttempts.push(rowListingShare);

      let fd = null;
      let fallbackPayload = null;
      const triedFb = new Set();
      inner: for (const fallbackRow of fallbackAttempts) {
        const dedupe = JSON.stringify(fallbackRow);
        if (triedFb.has(dedupe)) continue;
        triedFb.add(dedupe);
        for (const sel of directInsertSelectVariants) {
          const fallback = await supabase
            .from('chat_messages')
            .insert(fallbackRow)
            .select(sel)
            .single();
          if (!fallback.error) {
            fd = fallback.data;
            fallbackPayload = fallbackRow;
            break inner;
          }
          insertErr = fallback.error;
          const em = String(fallback.error.message || '').toLowerCase();
          if (
            (fallbackRow.media_type || fallbackRow.media_url) &&
            (em.includes('media_type') || em.includes('media_url'))
          ) {
            continue inner;
          }
          if (!isMissingColumnError(fallback.error)) {
            continue inner;
          }
        }
      }
      if (!fd || !fallbackPayload) {
        console.error('[POST /api/chat/messages] insert exhausted', insertErr?.message);
        return res.status(500).json({
          success: false,
          error: insertErr?.message || 'Failed to save message',
        });
      }
      await supabase.from('chat_conversations').update({ last_message_at: fd.created_at }).eq('id', convId);
      await upsertExclusiveOfferPending(supabase, {
        convId,
        body,
        listingId: listingToStore,
        brokerEmail: senderEmail,
        ownerEmail: receiverEmail,
      });
      await chatPush.notifyChatMessage(supabase, {
        conversationId: convId,
        senderEmail,
        recipientEmails: [receiverEmail],
        body,
        mediaType: fallbackPayload.media_type || null,
        listingShare: listingShareToStore,
        isGroup: false,
      });
      return res.json({
        success: true,
        conversation_id: convId,
        message: mapDirectMessageResponse(fd, fallbackPayload),
      });
    }
    await supabase.from('chat_conversations').update({ last_message_at: msg.created_at }).eq('id', convId);
    await upsertExclusiveOfferPending(supabase, {
      convId,
      body,
      listingId: listingToStore,
      brokerEmail: senderEmail,
      ownerEmail: receiverEmail,
    });
    await chatPush.notifyChatMessage(supabase, {
      conversationId: convId,
      senderEmail,
      recipientEmails: [receiverEmail],
      body,
      mediaType: winningPayload?.media_type || null,
      listingShare: listingShareToStore,
      isGroup: false,
    });
    res.json({
      success: true,
      conversation_id: convId,
      message: mapDirectMessageResponse(msg, winningPayload),
    });
  } catch (err) {
    console.error('POST /api/chat/messages:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/listings/:id/preview - lightweight listing preview for chat shared-post cards
app.get('/api/listings/:id/preview', async (req, res) => {
  try {
    const id = req.params.id;
    if (!id || !CHAT_LISTING_ID_UUID_RE.test(String(id).trim())) {
      return res.status(400).json({ success: false, error: 'Invalid id' });
    }
    let row = null;
    const PREVIEW_SELECT_WITH_CREATOR =
      'id, description, feed_post, property_type, main_image_url, additional_image_urls, video_url, video_hls_url, mux_playback_id, price, address, purpose, creator_email, creator_name, profile_image_url, subscription_id, general_details, category';
    const primary = await supabase
      .from('ads')
      .select(PREVIEW_SELECT_WITH_CREATOR)
      .eq('id', id)
      .maybeSingle();
    if (primary.error && isMissingColumnError(primary.error)) {
      const fb = await supabase
        .from('ads')
        .select('id, description, main_image_url, additional_image_urls, video_url, price, address, purpose')
        .eq('id', id)
        .maybeSingle();
      row = fb.error ? null : fb.data;
    } else if (!primary.error) {
      row = primary.data;
    } else {
      console.error('listing preview ad select err:', primary.error.message);
    }
    if (!row) {
      return res.json({
        success: true,
        listing: {
          id,
          description: '',
          mediaUrl: null,
          feedPost: false,
          propertyType: null,
          price: null,
          address: null,
          purpose: null,
          purposeLabel: 'למכירה',
          creatorEmail: null,
          creatorName: null,
          creatorProfileImageUrl: null,
          subscriptionId: null,
        },
      });
    }
    const additional = Array.isArray(row.additional_image_urls) ? row.additional_image_urls : [];
    const isPreviewVideoUrl = url => {
      const s = String(url || '').trim().toLowerCase();
      if (!s) return false;
      if (/\.(mp4|webm|mov|m4v|mkv|m3u8)(\?|#|$)/i.test(s)) return true;
      return s.includes('stream.mux.com');
    };
    const mainImage =
      row.main_image_url != null && String(row.main_image_url).trim()
        ? String(row.main_image_url).trim()
        : '';
    const extraStill = additional
      .map(u => (u != null ? String(u).trim() : ''))
      .find(u => u && !isPreviewVideoUrl(u));
    const stillUrl = (mainImage && !isPreviewVideoUrl(mainImage) ? mainImage : '') || extraStill || '';
    const videoUrl =
      (row.video_url && String(row.video_url).trim()) ||
      (mainImage && isPreviewVideoUrl(mainImage) ? mainImage : '') ||
      null;
    const videoHlsUrl =
      row.video_hls_url != null && String(row.video_hls_url).trim()
        ? String(row.video_hls_url).trim()
        : muxVideo.hlsFromPlaybackId(row.mux_playback_id);
    const muxPlayback = row.mux_playback_id != null ? String(row.mux_playback_id).trim() : '';
    const muxPoster = muxPlayback
      ? `https://image.mux.com/${muxPlayback}/thumbnail.jpg?time=0&width=480`
      : (() => {
          const m = String(videoHlsUrl || videoUrl || '').match(/stream\.mux\.com\/([A-Za-z0-9]+)/i);
          return m ? `https://image.mux.com/${m[1]}/thumbnail.jpg?time=0&width=480` : null;
        })();
    const mediaUrl = stillUrl || muxPoster || videoUrl || extraStill || null;
    const purposeRaw = row.purpose != null ? String(row.purpose).trim().toLowerCase() : '';
    const purposeLabel = purposeRaw === 'rent' ? 'להשכרה' : 'למכירה';
    const priceNum = row.price != null ? Number(row.price) : null;
    return res.json({
      success: true,
      listing: {
        id: row.id,
        description: row.description || '',
        mediaUrl: mediaUrl || null,
        videoUrl: videoUrl || null,
        videoHlsUrl: videoHlsUrl || null,
        posterUrl: stillUrl || muxPoster || null,
        feedPost: row.feed_post === true || row.feed_post === 'true' || row.feed_post === 't',
        propertyType: row.property_type || null,
        price: Number.isFinite(priceNum) ? priceNum : null,
        address: row.address != null && String(row.address).trim() ? String(row.address).trim() : null,
        purpose: purposeRaw || null,
        purposeLabel,
        creatorEmail: row.creator_email != null && String(row.creator_email).trim() ? String(row.creator_email).trim() : null,
        creatorName: row.creator_name != null && String(row.creator_name).trim() ? String(row.creator_name).trim() : null,
        creatorProfileImageUrl: row.profile_image_url != null && String(row.profile_image_url).trim() ? String(row.profile_image_url).trim() : null,
        subscriptionId: row.subscription_id != null ? String(row.subscription_id) : null,
        generalDetails: row.general_details ?? null,
        category: row.category != null ? row.category : null,
      },
    });
  } catch (err) {
    console.error('GET /api/listings/:id/preview:', err);
    return res.json({
      success: true,
      listing: {
        id: req.params.id || null,
        description: '',
        mediaUrl: null,
        feedPost: false,
        propertyType: null,
        price: null,
        address: null,
        purpose: null,
        purposeLabel: 'למכירה',
        creatorEmail: null,
        creatorName: null,
        creatorProfileImageUrl: null,
        subscriptionId: null,
      },
    });
  }
});

function escapeHtmlAttr(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const ANDROID_PACKAGE_ID = 'com.pi.frontend';
const PLAY_STORE_URL =
  process.env.PLAY_STORE_URL ||
  `https://play.google.com/store/apps/details?id=${ANDROID_PACKAGE_ID}`;
const APP_STORE_URL =
  process.env.APP_STORE_URL ||
  'https://apps.apple.com/search?term=pi%202701';
/** The website; phones get the app itself in the browser and open the shared post there. */
const PHONE_SITE_URL = (
  process.env.PHONE_SITE_URL || 'https://pi-web-two.vercel.app'
).replace(/\/+$/, '');
/** Android: try the installed app first (deep link to that post), then the website. */
const SHARE_TRY_OPEN_APP =
  String(process.env.SHARE_TRY_OPEN_APP || 'true').toLowerCase() !== 'false';

/**
 * Public share landing page. WhatsApp / Facebook / etc. open this HTTPS link.
 * Phones open that exact post on the website, with no store and no sign-up. Android tries
 * the installed app first; Safari would show an error when the app is missing, so iPhone doesn't.
 * Computers see links to the stores.
 */
app.get('/p/:id', async (req, res) => {
  const id = String(req.params.id || '').trim().toLowerCase();
  if (!CHAT_LISTING_ID_UUID_RE.test(id)) {
    return res.status(404).type('html').send('<!doctype html><html lang="he"><body>לא נמצא</body></html>');
  }
  let title = 'פוסט מפי 2701';
  let description = 'צפו בפוסט בפי 2701';
  let image = '';
  try {
    const {data} = await supabase
      .from('ads')
      .select('description, main_image_url, additional_image_urls')
      .eq('id', id)
      .maybeSingle();
    const desc = data?.description != null ? String(data.description).trim() : '';
    if (desc && desc.toLowerCase() !== 'פוסט' && desc.toLowerCase() !== 'post') {
      title = desc.slice(0, 80);
      description = desc.slice(0, 180);
    }
    const extra = Array.isArray(data?.additional_image_urls)
      ? data.additional_image_urls
      : [];
    image =
      (data?.main_image_url && String(data.main_image_url).trim()) ||
      (extra.find(u => u && String(u).trim()) || '');
  } catch (_) {
    /* still serve a working store landing page */
  }
  const publicUrl = `https://pi-back.vercel.app/p/${id}`;
  const appUrl = `pifrontend://post/${id}`;
  const siteUrl = `${PHONE_SITE_URL}/m/?post=${id}`;
  const intentUrl = `intent://post/${id}#Intent;scheme=pifrontend;package=${ANDROID_PACKAGE_ID};S.browser_fallback_url=${encodeURIComponent(siteUrl)};end`;
  const safeTitle = escapeHtmlAttr(title);
  const safeDesc = escapeHtmlAttr(description);
  const safeImage = escapeHtmlAttr(image);
  const safePlay = escapeHtmlAttr(PLAY_STORE_URL);
  const safeAppStore = escapeHtmlAttr(APP_STORE_URL);
  res
    .status(200)
    .type('html')
    .set('Cache-Control', 'public, max-age=60')
    .send(`<!doctype html>
<html lang="he" dir="rtl">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>${safeTitle}</title>
  <meta property="og:title" content="${safeTitle}"/>
  <meta property="og:description" content="${safeDesc}"/>
  <meta property="og:url" content="${escapeHtmlAttr(publicUrl)}"/>
  <meta property="og:type" content="article"/>
  ${safeImage ? `<meta property="og:image" content="${safeImage}"/>` : ''}
  <meta name="twitter:card" content="summary_large_image"/>
  <meta name="twitter:title" content="${safeTitle}"/>
  <meta name="twitter:description" content="${safeDesc}"/>
  <style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
      background:#1e1d27;color:#fff;font-family:Arial,sans-serif;text-align:center;padding:24px}
    .card{max-width:360px}
    h1{font-size:22px;margin:0 0 10px}
    p{color:#c9c7d6;line-height:1.5}
    a.btn{display:inline-block;margin:10px 6px 0;background:#fee787;color:#1e1d27;
      text-decoration:none;font-weight:700;padding:12px 22px;border-radius:999px}
    a.btn.ghost{background:transparent;color:#fee787;border:1px solid #fee787}
    .stores{display:none}
    body.is-desktop .stores{display:block}
    body.is-desktop .one-store{display:none}
  </style>
  <script>
    (function(){
      var ua = navigator.userAgent || '';
      var android = /android/i.test(ua);
      var ios = /iphone|ipad|ipod/i.test(ua);
      var siteUrl = ${JSON.stringify(siteUrl)};
      var tryApp = android && ${SHARE_TRY_OPEN_APP ? 'true' : 'false'};
      var siteTimer = null;
      var leftForApp = false;
      function goSite() {
        if (leftForApp || document.hidden) return;
        window.location.replace(siteUrl);
      }
      function cancelSite() {
        leftForApp = true;
        if (siteTimer) clearTimeout(siteTimer);
      }
      document.addEventListener('visibilitychange', function(){
        if (document.hidden) cancelSite();
      });
      window.addEventListener('pagehide', cancelSite);
      if (!android && !ios) {
        document.documentElement.classList.add('is-desktop');
        document.addEventListener('DOMContentLoaded', function(){
          document.body.classList.add('is-desktop');
        });
        return;
      }
      if (tryApp) {
        siteTimer = setTimeout(goSite, 1200);
        try { window.location.href = ${JSON.stringify(intentUrl)}; } catch (e) {}
      } else {
        goSite();
      }
    })();
  </script>
</head>
<body>
  <div class="card">
    <h1>פי 2701</h1>
    <p>${safeDesc}</p>
    <p class="one-store">פותחים את הפרסום…</p>
    <a class="btn one-store" id="appBtn" href="${escapeHtmlAttr(appUrl)}">פתח באפליקציה</a>
    <a class="btn ghost one-store" href="${escapeHtmlAttr(siteUrl)}">המשך באתר</a>
    <div class="stores">
      <p>הורידו את פי 2701</p>
      <a class="btn" href="${safePlay}">Google Play</a>
      <a class="btn" href="${safeAppStore}">App Store</a>
    </div>
  </div>
</body>
</html>`);
});

// POST /api/listings/:id/view - record a view (increment view_count)
app.post('/api/listings/:id/view', async (req, res) => {
  try {
    const id = req.params.id;
    if (!id) return res.status(400).json({ success: false, error: 'Missing listing id' });
    const { data: row, error: selectError } = await supabase.from('ads').select('view_count').eq('id', id).maybeSingle();
    if (selectError) {
      console.warn('View count select failed (column may be missing):', selectError.message);
      return res.status(200).json({ success: true });
    }
    const current = row?.view_count != null ? Number(row.view_count) : 0;
    const { error } = await supabase.from('ads').update({ view_count: current + 1 }).eq('id', id);
    if (error) {
      console.warn('View count update failed:', error.message);
      return res.status(200).json({ success: true });
    }
    return res.json({ success: true });
  } catch (e) {
    console.error('Error recording view:', e);
    return res.status(200).json({ success: true });
  }
});

// POST /api/listings/:id/share - increment share_count once per share action
app.post('/api/listings/:id/share', async (req, res) => {
  try {
    const id = req.params.id;
    if (!id) return res.status(400).json({ success: false, error: 'Missing listing id' });
    const countBy = Math.max(1, Number.isFinite(Number(req.body?.count)) ? Number(req.body.count) : 1);
    const { data: row, error: selectError } = await supabase
      .from('ads')
      .select('share_count')
      .eq('id', id)
      .maybeSingle();
    if (selectError) {
      console.warn('Share count select failed (column may be missing):', selectError.message);
      return res.status(200).json({ success: true });
    }
    const current = row?.share_count != null ? Number(row.share_count) : 0;
    const next = current + countBy;
    const { error } = await supabase.from('ads').update({ share_count: next }).eq('id', id);
    if (error) {
      console.warn('Share count update failed:', error.message);
      return res.status(200).json({ success: true, share_count: current });
    }
    return res.json({ success: true, share_count: next });
  } catch (e) {
    console.error('Error recording share:', e);
    return res.status(200).json({ success: true });
  }
});

// POST /api/listings/:id/contact — a phone tap or a Pi Chat open on this ad/post.
app.post('/api/listings/:id/contact', async (req, res) => {
  try {
    const id = req.params.id != null ? String(req.params.id).trim() : '';
    if (!id) return res.status(400).json({ success: false, error: 'Missing listing id' });
    const viewerId = req.body && req.body.user_id != null ? String(req.body.user_id).trim() : '';
    const { data: row, error: selectError } = await supabase
      .from('ads')
      .select('contact_count, subscription_id, owner_id')
      .eq('id', id)
      .maybeSingle();
    if (selectError) {
      console.warn('Contact count select failed (column may be missing):', selectError.message);
      return res.status(200).json({ success: true });
    }
    if (!row) return res.status(200).json({ success: true });
    const ownerIds = [row.subscription_id, row.owner_id]
      .filter(value => value != null && String(value).trim())
      .map(value => String(value).trim());
    const current = row.contact_count != null ? Number(row.contact_count) : 0;
    if (viewerId && ownerIds.includes(viewerId)) {
      return res.json({ success: true, contact_count: current, ignored: true });
    }
    const next = current + 1;
    const { error } = await supabase.from('ads').update({ contact_count: next }).eq('id', id);
    if (error) {
      console.warn('Contact count update failed:', error.message);
      return res.status(200).json({ success: true, contact_count: current });
    }
    return res.json({ success: true, contact_count: next });
  } catch (e) {
    console.error('Error recording contact:', e);
    return res.status(200).json({ success: true });
  }
});

function isPostListingRow(row) {
  if (!row) return false;
  const type = String(row.property_type || '').toLowerCase();
  if (type.includes('post')) return true;
  if (row.feed_post === true) return true;
  if (String(row.feed_post || '').toLowerCase() === 'true') return true;
  if (String(row.feed_post || '').toLowerCase() === 't') return true;
  const description = String(row.description || '').trim().toLowerCase();
  return description === 'פוסט' || description === 'post';
}

function isMissingTableError(err) {
  return err && (err.code === '42P01' || String(err.message || '').toLowerCase().includes('does not exist'));
}

function isMissingColumnError(err) {
  return err && err.code === '42703';
}

function isUuidLike(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    String(value || '').trim(),
  );
}

async function fetchAdRowWithFallback(id, reqTag, selectVariants, defaults = {}) {
  for (let i = 0; i < selectVariants.length; i += 1) {
    const selectExpr = selectVariants[i];
    const result = await supabase.from('ads').select(selectExpr).eq('id', id).maybeSingle();
    if (!result.error) {
      return { row: { ...defaults, ...(result.data || {}) }, error: null };
    }
    if (!isMissingColumnError(result.error) || i === selectVariants.length - 1) {
      console.error(`${reqTag} select failed`, {
        selectExpr,
        code: result.error.code,
        message: result.error.message,
        details: result.error.details,
        hint: result.error.hint,
      });
      return { row: null, error: result.error };
    }
    console.warn(`${reqTag} select fallback due to missing column`, {
      from: selectExpr,
      code: result.error.code,
      message: result.error.message,
    });
  }
  return { row: null, error: new Error('No select variants configured') };
}

async function fetchPostRowForLikeRoutes(id, reqTag) {
  return fetchAdRowWithFallback(
    id,
    reqTag,
    [
      'property_type, feed_post, description, post_like_count',
      'property_type, description, post_like_count',
      'property_type, description',
      'property_type',
    ],
    { feed_post: null, description: null, post_like_count: null },
  );
}

// POST /api/listings/:id/like - add like (user_id in body); increment ads.like_count if column exists
app.post('/api/listings/:id/like', async (req, res) => {
  try {
    const id = req.params.id;
    const user_id = (req.body && req.body.user_id != null) ? String(req.body.user_id).trim() : (req.query.user_id && String(req.query.user_id).trim());
    if (!id || !user_id) return res.status(400).json({ success: false, error: 'Missing listing id or user_id' });
    const { row: targetRow, error: targetErr } = await fetchAdRowWithFallback(
      id,
      '[POST /api/listings/:id/like]',
      ['property_type, feed_post, description', 'property_type, description', 'property_type'],
      { feed_post: null, description: null },
    );
    if (targetErr) return res.status(500).json({ success: false, error: targetErr.message });
    if (targetRow && isPostListingRow(targetRow)) {
      return res.status(400).json({
        success: false,
        error: 'This listing is a post. Use /api/posts/:id/like for post likes.',
      });
    }
    const { error } = await supabase.from('ad_likes').insert({ ad_id: id, user_id });
    if (error && error.code !== '23505') return res.status(500).json({ success: false, error: error.message }); // 23505 = duplicate key, already liked
    if (!error) {
      const { data: row, error: selectError } = await supabase.from('ads').select('like_count').eq('id', id).maybeSingle();
      if (!selectError && row != null) {
        const current = row.like_count != null ? Number(row.like_count) : 0;
        await supabase.from('ads').update({ like_count: current + 1 }).eq('id', id);
      }
    }
    return res.json({ success: true });
  } catch (e) {
    console.error('Error adding like:', e);
    return res.status(500).json({ success: false, error: e.message });
  }
});

// DELETE /api/listings/:id/like - remove like (user_id in query or body); decrement ads.like_count if column exists
app.delete('/api/listings/:id/like', async (req, res) => {
  try {
    const id = req.params.id;
    const user_id = (req.body && req.body.user_id != null) ? String(req.body.user_id).trim() : (req.query && req.query.user_id && String(req.query.user_id).trim());
    if (!id || !user_id) return res.status(400).json({ success: false, error: 'Missing listing id or user_id' });
    const { row: targetRow, error: targetErr } = await fetchAdRowWithFallback(
      id,
      '[DELETE /api/listings/:id/like]',
      ['property_type, feed_post, description', 'property_type, description', 'property_type'],
      { feed_post: null, description: null },
    );
    if (targetErr) return res.status(500).json({ success: false, error: targetErr.message });
    if (targetRow && isPostListingRow(targetRow)) {
      return res.status(400).json({
        success: false,
        error: 'This listing is a post. Use /api/posts/:id/like for post likes.',
      });
    }
    const { error } = await supabase.from('ad_likes').delete().eq('ad_id', id).eq('user_id', user_id);
    if (error) return res.status(500).json({ success: false, error: error.message });
    const { data: row, error: selectError } = await supabase.from('ads').select('like_count').eq('id', id).maybeSingle();
    if (!selectError && row != null) {
      const current = row.like_count != null ? Number(row.like_count) : 0;
      await supabase.from('ads').update({ like_count: Math.max(0, current - 1) }).eq('id', id);
    }
    return res.json({ success: true });
  } catch (e) {
    console.error('Error removing like:', e);
    return res.status(500).json({ success: false, error: e.message });
  }
});

// POST /api/posts/:id/like - add like (user_id in body); increment ads.post_like_count
app.post('/api/posts/:id/like', async (req, res) => {
  try {
    const id = req.params.id;
    const user_id = (req.body && req.body.user_id != null)
      ? String(req.body.user_id).trim()
      : (req.query.user_id && String(req.query.user_id).trim());
    const reqTag = `[POST /api/posts/${id}/like]`;
    console.log(`${reqTag} start`, { user_id });
    if (!id || !user_id) {
      return res.status(400).json({ success: false, error: 'Missing post id or user_id' });
    }
    const { row: rowType, error: typeErr } = await fetchPostRowForLikeRoutes(id, reqTag);
    if (typeErr) return res.status(500).json({ success: false, error: typeErr.message });
    if (!rowType) return res.status(404).json({ success: false, error: 'Post not found' });
    if (!isPostListingRow(rowType)) {
      return res.status(400).json({ success: false, error: 'Listing is not a post' });
    }
    let duplicateLike = false;
    let inserted = false;
    const { error: postLikesErr } = await supabase.from('post_likes').insert({ ad_id: id, user_id });
    if (postLikesErr) {
      if (postLikesErr.code === '23505') {
        duplicateLike = true;
      } else if (isMissingTableError(postLikesErr)) {
        console.warn(`${reqTag} post_likes table missing, fallback to ad_likes`, {
          code: postLikesErr.code,
          message: postLikesErr.message,
          details: postLikesErr.details,
          hint: postLikesErr.hint,
        });
        const { error: fallbackErr } = await supabase.from('ad_likes').insert({ ad_id: id, user_id });
        if (fallbackErr && fallbackErr.code !== '23505') {
          console.error(`${reqTag} fallback ad_likes insert failed`, fallbackErr);
          return res.status(500).json({ success: false, error: fallbackErr.message });
        }
        duplicateLike = fallbackErr?.code === '23505';
        inserted = !fallbackErr;
      } else {
        console.error(`${reqTag} post_likes insert failed`, postLikesErr);
        return res.status(500).json({ success: false, error: postLikesErr.message });
      }
    } else {
      inserted = true;
    }
    if (inserted && !duplicateLike) {
      const currentPostLikeCount =
        rowType.post_like_count != null ? Number(rowType.post_like_count) : 0;
      const { error: postCountErr } = await supabase
        .from('ads')
        .update({ post_like_count: currentPostLikeCount + 1 })
        .eq('id', id);
      if (postCountErr) {
        if (isMissingColumnError(postCountErr)) {
          console.warn(`${reqTag} post_like_count column missing, fallback to like_count`, {
            code: postCountErr.code,
            message: postCountErr.message,
          });
          const { data: likeRow } = await supabase.from('ads').select('like_count').eq('id', id).maybeSingle();
          const currentLikeCount = likeRow?.like_count != null ? Number(likeRow.like_count) : 0;
          const { error: likeCountErr } = await supabase
            .from('ads')
            .update({ like_count: currentLikeCount + 1 })
            .eq('id', id);
          if (likeCountErr) {
            console.error(`${reqTag} fallback like_count update failed`, likeCountErr);
            return res.status(500).json({ success: false, error: likeCountErr.message });
          }
        } else {
          console.error(`${reqTag} post_like_count update failed`, postCountErr);
          return res.status(500).json({ success: false, error: postCountErr.message });
        }
      }
    }
    console.log(`${reqTag} success`, { duplicateLike });
    return res.json({ success: true });
  } catch (e) {
    console.error('Error adding post like:', e);
    return res.status(500).json({ success: false, error: e.message });
  }
});

// DELETE /api/posts/:id/like - remove like; decrement ads.post_like_count
app.delete('/api/posts/:id/like', async (req, res) => {
  try {
    const id = req.params.id;
    const user_id = (req.body && req.body.user_id != null)
      ? String(req.body.user_id).trim()
      : (req.query && req.query.user_id && String(req.query.user_id).trim());
    const reqTag = `[DELETE /api/posts/${id}/like]`;
    console.log(`${reqTag} start`, { user_id });
    if (!id || !user_id) {
      return res.status(400).json({ success: false, error: 'Missing post id or user_id' });
    }
    const { row: rowType, error: typeErr } = await fetchPostRowForLikeRoutes(id, reqTag);
    if (typeErr) return res.status(500).json({ success: false, error: typeErr.message });
    if (!rowType) return res.status(404).json({ success: false, error: 'Post not found' });
    if (!isPostListingRow(rowType)) {
      return res.status(400).json({ success: false, error: 'Listing is not a post' });
    }
    let removedLike = false;
    const { data: deletedPostLikes, error: postLikesErr } = await supabase
      .from('post_likes')
      .delete()
      .eq('ad_id', id)
      .eq('user_id', user_id)
      .select('ad_id');
    if (postLikesErr) {
      if (isMissingTableError(postLikesErr)) {
        console.warn(`${reqTag} post_likes table missing, fallback delete from ad_likes`, {
          code: postLikesErr.code,
          message: postLikesErr.message,
        });
        const { data: deletedAdLikes, error: fallbackDelErr } = await supabase
          .from('ad_likes')
          .delete()
          .eq('ad_id', id)
          .eq('user_id', user_id)
          .select('ad_id');
        if (fallbackDelErr) {
          console.error(`${reqTag} fallback ad_likes delete failed`, fallbackDelErr);
          return res.status(500).json({ success: false, error: fallbackDelErr.message });
        }
        removedLike = Array.isArray(deletedAdLikes) && deletedAdLikes.length > 0;
      } else {
        console.error(`${reqTag} post_likes delete failed`, postLikesErr);
        return res.status(500).json({ success: false, error: postLikesErr.message });
      }
    } else {
      removedLike = Array.isArray(deletedPostLikes) && deletedPostLikes.length > 0;
    }
    if (!removedLike) {
      console.log(`${reqTag} no like row deleted (already unliked)`);
      return res.json({ success: true });
    }
    const current = rowType.post_like_count != null ? Number(rowType.post_like_count) : 0;
    const { error: postCountErr } = await supabase
      .from('ads')
      .update({ post_like_count: Math.max(0, current - 1) })
      .eq('id', id);
    if (postCountErr) {
      if (isMissingColumnError(postCountErr)) {
        console.warn(`${reqTag} post_like_count column missing, fallback decrement like_count`, {
          code: postCountErr.code,
          message: postCountErr.message,
        });
        const { data: likeRow } = await supabase.from('ads').select('like_count').eq('id', id).maybeSingle();
        const currentLikeCount = likeRow?.like_count != null ? Number(likeRow.like_count) : 0;
        const { error: likeCountErr } = await supabase
          .from('ads')
          .update({ like_count: Math.max(0, currentLikeCount - 1) })
          .eq('id', id);
        if (likeCountErr) {
          console.error(`${reqTag} fallback like_count decrement failed`, likeCountErr);
          return res.status(500).json({ success: false, error: likeCountErr.message });
        }
      } else {
        console.error(`${reqTag} post_like_count decrement failed`, postCountErr);
        return res.status(500).json({ success: false, error: postCountErr.message });
      }
    }
    console.log(`${reqTag} success`);
    return res.json({ success: true });
  } catch (e) {
    console.error('Error removing post like:', e);
    return res.status(500).json({ success: false, error: e.message });
  }
});

const POST_PUBLISHER_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function collectPostPublisherIds(supabase, postRow, adId) {
  const publisherIds = new Set();
  const addId = raw => {
    if (raw == null) return;
    const pid = String(raw).trim();
    if (POST_PUBLISHER_UUID_REGEX.test(pid)) publisherIds.add(pid);
  };
  if (postRow) {
    addId(postRow.subscription_id);
    addId(postRow.owner_id);
  }
  if (adId) {
    try {
      const { data: row } = await supabase
        .from('ads')
        .select('subscription_id, owner_id')
        .eq('id', adId)
        .maybeSingle();
      if (row) {
        addId(row.subscription_id);
        addId(row.owner_id);
      }
    } catch (_) {
      /* optional fallback */
    }
  }
  return publisherIds;
}

function commentIsFromPostPublisher(commentUserId, publisherIds, postRow = null) {
  const uid = commentUserId == null ? '' : String(commentUserId).trim();
  if (!uid) return false;
  if (publisherIds.has(uid)) return true;
  if (POST_PUBLISHER_UUID_REGEX.test(uid) && publisherIds.has(uid)) return true;
  if (postRow) {
    const owner = postRow.owner_id == null ? '' : String(postRow.owner_id).trim();
    const sub =
      postRow.subscription_id == null ? '' : String(postRow.subscription_id).trim();
    if (owner && owner === uid) return true;
    if (sub && sub === uid) return true;
  }
  return false;
}

// GET /api/posts/:id/comments - comments list for a post listing
app.get('/api/posts/:id/comments', async (req, res) => {
  try {
    const id = req.params.id;
    const userIdParam =
      typeof req.query.user_id === 'string' ? req.query.user_id.trim() : '';
    if (!id) return res.status(400).json({ success: false, error: 'Missing post id' });
    const { row: postRow, error: postErr } = await fetchAdRowWithFallback(
      id,
      `[GET /api/posts/${id}/comments]`,
      [
        'id, property_type, feed_post, description, subscription_id, owner_id',
        'id, property_type, description, subscription_id, owner_id',
        'id, property_type, subscription_id, owner_id',
        'id, property_type',
      ],
      { feed_post: null, description: null },
    );
    if (postErr) return res.status(500).json({ success: false, error: postErr.message });
    if (!postRow) return res.status(404).json({ success: false, error: 'Post not found' });
    if (!isPostListingRow(postRow)) {
      return res.status(400).json({ success: false, error: 'Listing is not a post' });
    }
    const publisherIds = await collectPostPublisherIds(supabase, postRow, id);
    const { data: rows, error } = await supabase
      .from('post_comments')
      .select('id, ad_id, user_id, comment_text, commenter_name, commenter_image_url, comment_image_url, likes_count, dislikes_count, created_at')
      .eq('ad_id', id)
      .order('created_at', { ascending: false });
    if (error) return res.status(500).json({ success: false, error: error.message });
    const blockedRefs = await accountSafety.blockedRefsFor(userIdParam);
    let reactionByCommentId = {};
    if (userIdParam && rows && rows.length > 0) {
      try {
        const ids = rows.map(r => r.id).filter(Boolean);
        const { data: reactionRows } = await supabase
          .from('post_comment_reactions')
          .select('comment_id, reaction_type')
          .eq('user_id', userIdParam)
          .in('comment_id', ids);
        reactionByCommentId = (reactionRows || []).reduce((acc, r) => {
          if (r.comment_id) acc[r.comment_id] = r.reaction_type || null;
          return acc;
        }, {});
      } catch (_) { /* optional table may not exist yet */ }
    }
    return res.json({
      success: true,
      comments: (rows || [])
        .filter(r => !blockedRefs.has(String(r.user_id || '').trim().toLowerCase()))
        .map(r => ({
        id: r.id,
        ad_id: r.ad_id,
        user_id: r.user_id,
        comment_text: r.comment_text || '',
        commenter_name: r.commenter_name || 'משתמש',
        commenter_image_url: r.commenter_image_url || null,
        comment_image_url: r.comment_image_url || null,
        likes_count: r.likes_count != null ? Number(r.likes_count) : 0,
        dislikes_count: r.dislikes_count != null ? Number(r.dislikes_count) : 0,
        my_reaction: reactionByCommentId[r.id] || null,
        is_publisher: commentIsFromPostPublisher(r.user_id, publisherIds, postRow),
        created_at: r.created_at,
      })),
    });
  } catch (e) {
    console.error('GET /api/posts/:id/comments:', e);
    return res.status(500).json({ success: false, error: e.message });
  }
});

// POST /api/posts/:id/comments - add comment and increment ads.comment_count
app.post('/api/posts/:id/comments', async (req, res) => {
  try {
    const id = req.params.id;
    const user_id =
      req.body && req.body.user_id != null ? String(req.body.user_id).trim() : null;
    const text =
      req.body && req.body.text != null ? String(req.body.text).trim() : '';
    const imageUrlRaw =
      req.body && req.body.image_url != null ? String(req.body.image_url).trim() : '';
    if (!id || !user_id) {
      return res.status(400).json({ success: false, error: 'Missing post id or user_id' });
    }
    if (!text && !imageUrlRaw) {
      return res.status(400).json({ success: false, error: 'Comment text or image is required' });
    }
    if (hasOffensiveText(text)) {
      return res.status(422).json({ success: false, error: CONTENT_BLOCKED_MESSAGE });
    }
    const { row: postRow, error: postErr } = await fetchAdRowWithFallback(
      id,
      `[POST /api/posts/${id}/comments]`,
      [
        'id, property_type, feed_post, description, comment_count, subscription_id, owner_id',
        'id, property_type, description, comment_count, subscription_id, owner_id',
        'id, property_type, description, comment_count',
        'id, property_type, description',
        'id, property_type',
      ],
      { feed_post: null, description: null, comment_count: 0 },
    );
    if (postErr) return res.status(500).json({ success: false, error: postErr.message });
    if (!postRow) return res.status(404).json({ success: false, error: 'Post not found' });
    if (!isPostListingRow(postRow)) {
      return res.status(400).json({ success: false, error: 'Listing is not a post' });
    }

    let commenterName = 'משתמש';
    let commenterImageUrl = null;
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (uuidRegex.test(user_id)) {
      const { data: sub } = await supabase
        .from('subscriptions')
        .select('subscription_type, name, business_name, contact_person_name, profile_picture_url, company_logo_url')
        .eq('id', user_id)
        .maybeSingle();
      if (sub) {
        const subType = String(sub.subscription_type || '').toLowerCase();
        commenterName =
          isCompanyLikeSubscriptionType(subType)
            ? (sub.business_name || sub.name || sub.contact_person_name || commenterName)
            : (sub.name || sub.contact_person_name || sub.business_name || commenterName);
        commenterImageUrl = sub.profile_picture_url || sub.company_logo_url || null;
      }
    } else {
      const { data: cp } = await supabase
        .from('chat_participants')
        .select('display_name, profile_picture_url')
        .eq('user_id', user_id)
        .maybeSingle();
      if (cp) {
        commenterName = cp.display_name || commenterName;
        commenterImageUrl = cp.profile_picture_url || null;
      }
    }

    const { data: inserted, error: insErr } = await supabase
      .from('post_comments')
      .insert({
        ad_id: id,
        user_id,
        comment_text: text,
        commenter_name: commenterName,
        commenter_image_url: commenterImageUrl,
        comment_image_url: imageUrlRaw || null,
      })
      .select('id, ad_id, user_id, comment_text, commenter_name, commenter_image_url, comment_image_url, likes_count, dislikes_count, created_at')
      .single();
    if (insErr) return res.status(500).json({ success: false, error: insErr.message });

    const currentCount = postRow.comment_count != null ? Number(postRow.comment_count) : 0;
    await supabase.from('ads').update({ comment_count: currentCount + 1 }).eq('id', id);

    const publisherIds = await collectPostPublisherIds(supabase, postRow, id);

    return res.json({
      success: true,
      comment: {
        id: inserted.id,
        ad_id: inserted.ad_id,
        user_id: inserted.user_id,
        comment_text: inserted.comment_text || '',
        commenter_name: inserted.commenter_name || commenterName,
        commenter_image_url: inserted.commenter_image_url || commenterImageUrl,
        comment_image_url: inserted.comment_image_url || null,
        likes_count: inserted.likes_count != null ? Number(inserted.likes_count) : 0,
        dislikes_count: inserted.dislikes_count != null ? Number(inserted.dislikes_count) : 0,
        my_reaction: null,
        is_publisher: commentIsFromPostPublisher(
          inserted.user_id,
          publisherIds,
          postRow,
        ),
        created_at: inserted.created_at,
      },
    });
  } catch (e) {
    console.error('POST /api/posts/:id/comments:', e);
    return res.status(500).json({ success: false, error: e.message });
  }
});

// POST /api/posts/:id/comments/:commentId/reaction - set like/dislike reaction on comment
app.post('/api/posts/:id/comments/:commentId/reaction', async (req, res) => {
  try {
    const id = req.params.id;
    const commentId = req.params.commentId;
    const user_id =
      req.body && req.body.user_id != null ? String(req.body.user_id).trim() : null;
    const reaction_type =
      req.body && req.body.reaction_type != null
        ? String(req.body.reaction_type).trim().toLowerCase()
        : '';
    if (!id || !commentId || !user_id) {
      return res.status(400).json({ success: false, error: 'Missing post id, comment id or user_id' });
    }
    if (!isUuidLike(commentId)) {
      return res.status(400).json({ success: false, error: 'Invalid comment id' });
    }
    if (reaction_type !== 'like' && reaction_type !== 'dislike') {
      return res.status(400).json({ success: false, error: 'reaction_type must be like/dislike' });
    }

    const { data: commentRow, error: commentErr } = await supabase
      .from('post_comments')
      .select('id, ad_id, likes_count, dislikes_count')
      .eq('id', commentId)
      .eq('ad_id', id)
      .maybeSingle();
    if (commentErr) return res.status(500).json({ success: false, error: commentErr.message });
    if (!commentRow) return res.status(404).json({ success: false, error: 'Comment not found' });

    const { data: existing } = await supabase
      .from('post_comment_reactions')
      .select('reaction_type')
      .eq('comment_id', commentId)
      .eq('user_id', user_id)
      .maybeSingle();
    const prevReaction = existing?.reaction_type || null;
    if (prevReaction === reaction_type) {
      return res.json({ success: true });
    }

    if (existing) {
      const { error: upErr } = await supabase
        .from('post_comment_reactions')
        .update({ reaction_type })
        .eq('comment_id', commentId)
        .eq('user_id', user_id);
      if (upErr) return res.status(500).json({ success: false, error: upErr.message });
    } else {
      const { error: insErr } = await supabase
        .from('post_comment_reactions')
        .insert({
          comment_id: commentId,
          ad_id: id,
          user_id,
          reaction_type,
        });
      if (insErr) return res.status(500).json({ success: false, error: insErr.message });
    }

    let likes = Number(commentRow.likes_count || 0);
    let dislikes = Number(commentRow.dislikes_count || 0);
    if (prevReaction === 'like') likes = Math.max(0, likes - 1);
    if (prevReaction === 'dislike') dislikes = Math.max(0, dislikes - 1);
    if (reaction_type === 'like') likes += 1;
    if (reaction_type === 'dislike') dislikes += 1;

    const { error: updCountErr } = await supabase
      .from('post_comments')
      .update({ likes_count: likes, dislikes_count: dislikes })
      .eq('id', commentId);
    if (updCountErr) return res.status(500).json({ success: false, error: updCountErr.message });

    return res.json({ success: true });
  } catch (e) {
    console.error('POST /api/posts/:id/comments/:commentId/reaction:', e);
    return res.status(500).json({ success: false, error: e.message });
  }
});

// DELETE /api/posts/:id/comments/:commentId/reaction - clear reaction
app.delete('/api/posts/:id/comments/:commentId/reaction', async (req, res) => {
  try {
    const id = req.params.id;
    const commentId = req.params.commentId;
    const user_id =
      req.query && req.query.user_id != null ? String(req.query.user_id).trim() : null;
    if (!id || !commentId || !user_id) {
      return res.status(400).json({ success: false, error: 'Missing post id, comment id or user_id' });
    }
    if (!isUuidLike(commentId)) {
      return res.status(400).json({ success: false, error: 'Invalid comment id' });
    }
    const { data: existing } = await supabase
      .from('post_comment_reactions')
      .select('reaction_type')
      .eq('comment_id', commentId)
      .eq('user_id', user_id)
      .maybeSingle();
    if (!existing) return res.json({ success: true });

    const { data: commentRow } = await supabase
      .from('post_comments')
      .select('likes_count, dislikes_count')
      .eq('id', commentId)
      .eq('ad_id', id)
      .maybeSingle();

    const { error: delErr } = await supabase
      .from('post_comment_reactions')
      .delete()
      .eq('comment_id', commentId)
      .eq('user_id', user_id);
    if (delErr) return res.status(500).json({ success: false, error: delErr.message });

    if (commentRow) {
      let likes = Number(commentRow.likes_count || 0);
      let dislikes = Number(commentRow.dislikes_count || 0);
      if (existing.reaction_type === 'like') likes = Math.max(0, likes - 1);
      if (existing.reaction_type === 'dislike') dislikes = Math.max(0, dislikes - 1);
      await supabase
        .from('post_comments')
        .update({ likes_count: likes, dislikes_count: dislikes })
        .eq('id', commentId);
    }
    return res.json({ success: true });
  } catch (e) {
    console.error('DELETE /api/posts/:id/comments/:commentId/reaction:', e);
    return res.status(500).json({ success: false, error: e.message });
  }
});
// Media URLs reference files in storage bucket: user-photo-video
/**
 * מנוי לחברות quota gate. Returns a Hebrew error string when the company has
 * reached its plan's listing cap, otherwise null. Posts and every non-company
 * subscription type (brokers, professionals, משווקי פרויקטים) are exempt.
 */
async function getCompanyListingQuotaError(adRecord) {
  const subscriptionId = adRecord?.subscription_id;
  if (!subscriptionId) return null;
  if (adRecord.feed_post === true) return null;

  const {data: sub, error: subErr} = await supabase
    .from('subscriptions')
    .select('subscription_type, company_plan')
    .eq('id', subscriptionId)
    .maybeSingle();
  if (subErr || !sub) return null;
  const subType = String(sub.subscription_type || '');
  if (subType !== 'company' && subType !== 'business') return null;

  const plan = String(sub.company_plan || '').trim();
  if (!Object.prototype.hasOwnProperty.call(COMPANY_LISTING_LIMIT_BY_PLAN, plan)) {
    return null;
  }
  const limit = COMPANY_LISTING_LIMIT_BY_PLAN[plan];
  if (limit == null) return null;

  const {count, error: countErr} = await supabase
    .from('ads')
    .select('id', {count: 'exact', head: true})
    .eq('subscription_id', subscriptionId)
    .not('feed_post', 'is', true);
  if (countErr) return null;

  if (Number(count || 0) >= limit) {
    return `עברת את המכסה — החשבון שלך מאפשר עד ${limit} מודעות פעילות. ניתן למחוק מודעה קיימת. פרסום פוסטים נשאר ללא הגבלה.`;
  }
  return null;
}

/**
 * Marketing-manager plans cap published projects for the whole office.
 * A marketer who joined with a code is counted against the manager's plan.
 * Feed posts are not counted. `team10` is unlimited.
 */
async function getMarketerListingQuotaError(adRecord) {
  const subscriptionId = adRecord?.subscription_id;
  if (!subscriptionId) return null;
  if (adRecord.feed_post === true) return null;

  const {data: sub, error: subErr} = await supabase
    .from('subscriptions')
    .select('id, subscription_type, marketer_plan, parent_subscription_id')
    .eq('id', subscriptionId)
    .maybeSingle();
  if (subErr || !sub) return null;
  if (String(sub.subscription_type || '') !== 'project_marketer') return null;

  let officeId = sub.id;
  let plan = String(sub.marketer_plan || '').trim();
  if (sub.parent_subscription_id) {
    officeId = sub.parent_subscription_id;
    const {data: parent, error: parentErr} = await supabase
      .from('subscriptions')
      .select('marketer_plan')
      .eq('id', officeId)
      .maybeSingle();
    if (parentErr || !parent) return null;
    plan = String(parent.marketer_plan || '').trim();
  }
  if (!Object.prototype.hasOwnProperty.call(MARKETER_LISTING_LIMIT_BY_PLAN, plan)) {
    return null;
  }
  const limit = MARKETER_LISTING_LIMIT_BY_PLAN[plan];
  if (limit == null) return null;

  const {data: members, error: membersErr} = await supabase
    .from('subscriptions')
    .select('id')
    .eq('parent_subscription_id', officeId);
  if (membersErr) return null;
  const ids = [officeId, ...(members || []).map(row => row.id)];

  const {count, error: countErr} = await supabase
    .from('ads')
    .select('id', {count: 'exact', head: true})
    .in('subscription_id', ids)
    .not('feed_post', 'is', true);
  if (countErr) return null;

  if (Number(count || 0) >= limit) {
    return `עברת את המכסה — החשבון שלך מאפשר עד ${limit} פרויקטים פעילים. ניתן למחוק פרויקט קיים. פרסום פוסטים נשאר ללא הגבלה.`;
  }
  return null;
}

/** Every free-text value people can read on a listing, post or story (links excluded). */
function publicTextsOf(value) {
  if (typeof value === 'string') return /^https?:\/\//i.test(value.trim()) ? [] : [value];
  if (Array.isArray(value)) return value.flatMap(publicTextsOf);
  if (value && typeof value === 'object') return Object.values(value).flatMap(publicTextsOf);
  return [];
}

app.post('/api/listings', async (req, res) => {
  try {
    const adRecord = await buildAdRecordFromListingBody(req.body, supabase);
    if (hasOffensiveText(...publicTextsOf(adRecord))) {
      return res.status(422).json({ success: false, error: CONTENT_BLOCKED_MESSAGE });
    }

    const lockError = await accountLock.lockErrorFor(adRecord.subscription_id);
    if (lockError) return res.status(402).json(lockError);

    const quotaError = await getCompanyListingQuotaError(adRecord);
    if (quotaError) {
      return res.status(409).json({success: false, error: quotaError});
    }
    const marketerQuotaError = await getMarketerListingQuotaError(adRecord);
    if (marketerQuotaError) {
      return res.status(409).json({success: false, error: marketerQuotaError});
    }

    const { data: ad, error: insertError } = await supabase
      .from('ads')
      .insert([adRecord])
      .select()
      .single();

    if (insertError) {
      console.error('Error creating ad:', insertError);
      return res.status(500).json({
        success: false,
        error: 'Failed to create listing',
        details: insertError.message
      });
    }

    // Await Mux asset creation so the HLS URL is persisted before responding.
    // On serverless (Vercel) a fire-and-forget setImmediate is frozen once the
    // response is sent and never runs, which left video posts without a stream.
    if (ad.video_url && muxVideo.isVideoUrl(ad.video_url)) {
      try {
        const result = await muxVideo.startProcessing(
          supabase,
          'ad',
          ad.id,
          ad.video_url,
        );
        if (result && result.playbackId) {
          ad.mux_asset_id = result.assetId || ad.mux_asset_id;
          ad.mux_playback_id = result.playbackId;
          ad.video_hls_url = muxVideo.hlsFromPlaybackId(result.playbackId);
          ad.video_status = result.status || 'processing';
        }
      } catch (muxErr) {
        // Mux over quota or unavailable — keep the raw video_url so the client
        // can still play the MP4 directly.
        console.error('[mux] ad create processing failed:', muxErr.message);
      }
    }

    // Post → professional-type notification: opt-in step in the publish flow.
    // Best-effort — never blocks or fails the publish response.
    const adIsFeedPost =
      ad.feed_post === true || ad.feed_post === 'true' || ad.feed_post === 't';
    if (adIsFeedPost) {
      const notifyTypesRaw =
        req.body.notify_professional_types ?? req.body.notifyProfessionalTypes;
      const notifyTypes = Array.isArray(notifyTypesRaw)
        ? notifyTypesRaw.map(t => String(t || '').trim()).filter(Boolean)
        : [];
      if (notifyTypes.length > 0) {
        try {
          await notifyProfessionalsAboutPost(ad, notifyTypes);
        } catch (notifyErr) {
          console.error('[professional-notify] post-publish hook failed:', notifyErr.message);
        }
      }
    }

    if (!adIsFeedPost && ad.status === 'published' && ad.is_frozen !== true) {
      try {
        await notifyNewPropertyChat(supabase, ad, sendPropertyAlertChat);
      } catch (alertErr) {
        console.error('[property-alerts] create hook failed:', alertErr.message);
      }
    }

    res.status(201).json({
      success: true,
      id: ad.id,
      listing: {
        ...ad,
        ...muxVideo.shapeListingVideoFields(ad),
      },
    });
  } catch (error) {
    console.error('Error in POST /api/listings:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

const LISTING_AD_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// PUT /api/listings/:id — full update (same body shape as POST)
app.put('/api/listings/:id', async (req, res) => {
  try {
    const id = req.params.id != null ? String(req.params.id).trim() : '';
    if (!LISTING_AD_UUID_RE.test(id)) {
      return res.status(400).json({ success: false, error: 'Invalid listing id' });
    }
    const adRecord = await buildAdRecordFromListingBody(req.body, supabase);
    if (hasOffensiveText(...publicTextsOf(adRecord))) {
      return res.status(422).json({ success: false, error: CONTENT_BLOCKED_MESSAGE });
    }
    const { data: existingAd } = await supabase
      .from('ads')
      .select(
        'video_url, main_image_url, sales_image_url, subscription_id, feed_post, general_details, status',
      )
      .eq('id', id)
      .maybeSingle();
    const lockError = await accountLock.lockErrorFor(existingAd?.subscription_id);
    if (lockError) return res.status(402).json(lockError);

    const { data: ad, error: updateError } = await supabase
      .from('ads')
      .update(adRecord)
      .eq('id', id)
      .select()
      .single();

    if (updateError) {
      console.error('Error updating ad:', updateError);
      return res.status(500).json({
        success: false,
        error: 'Failed to update listing',
        details: updateError.message,
      });
    }
    if (!ad) {
      return res.status(404).json({ success: false, error: 'Listing not found' });
    }

    if (ad.video_url && muxVideo.isVideoUrl(ad.video_url)) {
      const prev = existingAd?.video_url && String(existingAd.video_url).trim();
      const next = String(ad.video_url).trim();
      if (next !== prev) {
        try {
          const result = await muxVideo.startProcessing(
            supabase,
            'ad',
            ad.id,
            ad.video_url,
          );
          if (result && result.playbackId) {
            ad.mux_asset_id = result.assetId || ad.mux_asset_id;
            ad.mux_playback_id = result.playbackId;
            ad.video_hls_url = muxVideo.hlsFromPlaybackId(result.playbackId);
            ad.video_status = result.status || 'processing';
          }
        } catch (muxErr) {
          console.error('[mux] ad update processing failed:', muxErr.message);
        }
      }
    }

    const prevSales = normalizeMediaUrl(existingAd?.sales_image_url);
    const nextSales = normalizeMediaUrl(ad.sales_image_url);
    if (nextSales && ad.subscription_id && prevSales) {
      await syncSalesImageMirrors(
        supabase,
        ad.subscription_id,
        prevSales,
        nextSales,
        ad,
      );
    }
    // Older companion posts were created with the ad's description, which the
    // feed then drew as text on the post. Normalize them to a neutral caption.
    if (nextSales && ad.subscription_id) {
      try {
        const { data: mirrorPosts } = await supabase
          .from('ads')
          .select('id, main_image_url, video_url, description')
          .eq('subscription_id', String(ad.subscription_id).trim())
          .eq('feed_post', true);
        const staleCaption = (mirrorPosts || []).filter(
          (row) =>
            (normalizeMediaUrl(row.main_image_url) === nextSales ||
              normalizeMediaUrl(row.video_url) === nextSales) &&
            String(row.description || '').trim() !== 'פוסט',
        );
        for (const row of staleCaption) {
          await supabase
            .from('ads')
            .update({ description: 'פוסט' })
            .eq('id', row.id);
        }
      } catch (descErr) {
        console.error('[sales-image] companion post caption cleanup:', descErr);
      }
    }

    let feedPostStorySync = null;
    if (ad.feed_post && ad.subscription_id && existingAd) {
      feedPostStorySync = await syncFeedPostStoryOnListingUpdate(
        supabase,
        existingAd,
        ad,
      );
    }

    const updatedIsFeedPost =
      ad.feed_post === true || ad.feed_post === 'true' || ad.feed_post === 't';
    if (
      existingAd &&
      existingAd.status !== 'published' &&
      ad.status === 'published' &&
      !updatedIsFeedPost &&
      ad.is_frozen !== true
    ) {
      try {
        await notifyNewPropertyChat(supabase, ad, sendPropertyAlertChat);
      } catch (alertErr) {
        console.error('[property-alerts] update hook failed:', alertErr.message);
      }
    }

    res.status(200).json({
      success: true,
      id: ad.id,
      listing: {
        ...ad,
        ...muxVideo.shapeListingVideoFields(ad),
      },
      feedPostStorySync,
    });
  } catch (error) {
    console.error('Error in PUT /api/listings/:id:', error);
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

// PATCH /api/listings/:id - update a listing (e.g. is_frozen, exposure_level)
app.patch('/api/listings/:id', async (req, res) => {
  try {
    const id = req.params.id;
    const body = req.body || {};
    const { is_frozen: isFrozen, exposure_level: exposureLevel } = body;

    if (id == null || id === '') {
      return res.status(400).json({ success: false, error: 'Listing id required' });
    }

    const updates = {};
    if (['low', 'medium', 'high'].includes(String(exposureLevel || '').toLowerCase())) {
      updates.exposure_level = String(exposureLevel).toLowerCase();
    }
    if (typeof isFrozen === 'boolean') {
      updates.is_frozen = isFrozen;
    }
    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ success: false, error: 'No valid fields to update' });
    }

    const { data: ad, error } = await supabase
      .from('ads')
      .update(updates)
      .eq('id', id)
      .select()
      .single();

    if (error) {
      console.error('Error updating listing:', error);
      // PGRST204 = column not in schema cache (migration not run or Supabase cache stale)
      if (error.code === 'PGRST204' && (error.message || '').includes('is_frozen')) {
        return res.status(503).json({
          success: false,
          error: 'Database schema missing is_frozen column. Run the migration in Supabase SQL Editor (migration-ads-add-is-frozen.sql) and wait a few seconds for the schema cache to refresh.',
          code: 'SCHEMA_MIGRATION_NEEDED'
        });
      }
      return res.status(500).json({
        success: false,
        error: 'Failed to update listing',
        details: error.message
      });
    }
    if (!ad) {
      return res.status(404).json({ success: false, error: 'Listing not found' });
    }

    res.json({ success: true, listing: ad });
  } catch (error) {
    console.error('Error in PATCH /api/listings/:id:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// DELETE /api/listings/:id — remove an ad/post owned by the current user.
// Query: user_email (required), subscription_id (optional — logged-in account).
// One email can map to multiple subscriptions; ownership matches ANY of them
// (or the explicit subscription_id if it belongs to that email).
app.delete('/api/listings/:id', async (req, res) => {
  try {
    const id = req.params.id != null ? String(req.params.id).trim() : '';
    if (!LISTING_AD_UUID_RE.test(id)) {
      return res.status(400).json({ success: false, error: 'Invalid listing id' });
    }

    const userEmail =
      typeof req.query.user_email === 'string'
        ? req.query.user_email.trim()
        : typeof req.body?.user_email === 'string'
          ? req.body.user_email.trim()
          : '';
    const preferredSubRaw =
      typeof req.query.subscription_id === 'string'
        ? req.query.subscription_id.trim()
        : typeof req.body?.subscription_id === 'string'
          ? req.body.subscription_id.trim()
          : '';
    const preferredSubId = LISTING_AD_UUID_RE.test(preferredSubRaw)
      ? preferredSubRaw
      : '';

    const emailSubIds = await resolveSubscriptionIdsByEmail(userEmail);
    if (!emailSubIds.length) {
      return res.status(400).json({
        success: false,
        error: 'user_email invalid or not a subscription',
      });
    }

    // If client sends the logged-in subscription_id, it must belong to this email
    // (prevents deleting with someone else's sub id + a shared/guessed email).
    if (preferredSubId && !emailSubIds.includes(preferredSubId)) {
      return res.status(403).json({
        success: false,
        error: 'Not allowed to delete this listing',
      });
    }

    const { data: ad, error: fetchErr } = await supabase
      .from('ads')
      .select('id, subscription_id, owner_id')
      .eq('id', id)
      .maybeSingle();
    if (fetchErr) {
      return res.status(500).json({ success: false, error: fetchErr.message });
    }
    if (!ad) {
      return res.status(404).json({ success: false, error: 'Listing not found' });
    }

    // Own if ad belongs to ANY subscription on this email (multi-account).
    if (!listingOwnedBySubscriptionIds(ad, emailSubIds)) {
      return res.status(403).json({
        success: false,
        error: 'Not allowed to delete this listing',
      });
    }

    await supabase.from('listing_boosts').delete().eq('ad_id', id);
    await supabase.from('post_comment_reactions').delete().eq('ad_id', id);
    await supabase.from('post_comments').delete().eq('ad_id', id);
    await supabase.from('post_likes').delete().eq('ad_id', id);
    await supabase.from('ad_likes').delete().eq('ad_id', id);
    try {
      await supabase.from('profile_reviews').delete().eq('listing_id', id);
    } catch (_) {
      /* listing_id column may be absent */
    }

    const { error: delErr } = await supabase.from('ads').delete().eq('id', id);
    if (delErr) {
      console.error('Error deleting listing:', delErr);
      return res.status(500).json({
        success: false,
        error: 'Failed to delete listing',
        details: delErr.message,
      });
    }

    res.json({ success: true, id });
  } catch (error) {
    console.error('Error in DELETE /api/listings/:id:', error);
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

// ==================== USER SEARCH HISTORY ENDPOINTS ====================
// Recent user searches shown in the TikTok feed "אחרונים" list.

/** Limit for how many recent searches to return per user. */
const USER_SEARCH_RECENT_LIMIT = 25;

// GET /api/search/users/recent?user_email=...
// Returns the current user's recent searches, newest first, joined with the target's display info.
app.get('/api/search/users/recent', async (req, res) => {
  try {
    const userSubId = await resolveSubscriptionIdByEmail(req.query.user_email);
    if (!userSubId) {
      return res.status(400).json({ success: false, error: 'user_email invalid or not a subscription' });
    }
    const { data: rows, error } = await supabase
      .from('user_search_history')
      .select('id, target_subscription_id, updated_at')
      .eq('user_subscription_id', userSubId)
      .order('updated_at', { ascending: false })
      .limit(USER_SEARCH_RECENT_LIMIT);
    if (error) {
      if (error.code === '42P01' || (error.message || '').toLowerCase().includes('user_search_history')) {
        return res.status(503).json({
          success: false,
          error: 'Run migration-user-search-history.sql in Supabase SQL Editor.',
          code: 'SCHEMA_MIGRATION_NEEDED',
        });
      }
      return res.status(500).json({ success: false, error: error.message });
    }
    const list = Array.isArray(rows) ? rows : [];
    const targetIds = [...new Set(list.map(r => r.target_subscription_id).filter(Boolean))];
    let subs = [];
    if (targetIds.length > 0) {
      const { data: subRows } = await supabase
        .from('subscriptions')
        .select(
          'id, email, name, contact_person_name, subscription_type, business_name, broker_office_name, profile_picture_url, company_logo_url',
        )
        .in('id', targetIds);
      subs = subRows || [];
    }
    const subsById = Object.fromEntries(subs.map(s => [String(s.id), s]));
    // BnB business hosts are regular `user` accounts that often have no profile
    // photo — their only image lives on the ad, so fall back to it.
    const bnbLogoBySubId = {};
    const subsWithoutPhoto = subs
      .filter((s) => !s.profile_picture_url && !s.company_logo_url)
      .map((s) => String(s.id));
    if (subsWithoutPhoto.length > 0) {
      const { data: bnbRows } = await supabase
        .from('ads')
        .select('subscription_id, bnb_business_logo_url, created_at')
        .in('subscription_id', subsWithoutPhoto)
        .eq('category', 5)
        .not('bnb_business_logo_url', 'is', null)
        .order('created_at', { ascending: false });
      for (const r of bnbRows || []) {
        const key = String(r.subscription_id);
        if (!bnbLogoBySubId[key]) bnbLogoBySubId[key] = r.bnb_business_logo_url;
      }
    }
    const recent = list
      .map(row => {
        const sub = subsById[String(row.target_subscription_id)];
        if (!sub) return null;
        const type = (sub.subscription_type || '').toLowerCase();
        let name = null;
        if (isCompanyLikeSubscriptionType(type)) name = sub.business_name || sub.name || sub.contact_person_name || null;
        else if (type === 'broker') name = sub.broker_office_name || sub.name || sub.contact_person_name || null;
        else if (type === 'professional') name = sub.name || sub.business_name || sub.contact_person_name || null;
        else name = sub.name || sub.contact_person_name || sub.business_name || null;
        const pic = asPublicImageUrl(
          sub.profile_picture_url ||
            (isCompanyLikeSubscriptionType(type) ? sub.company_logo_url : null) ||
            bnbLogoBySubId[String(sub.id)] ||
            null,
        );
        return {
          id: row.id,
          target_subscription_id: row.target_subscription_id,
          updated_at: row.updated_at,
          name: name || 'משתמש',
          email: sub.email || null,
          subscription_type: sub.subscription_type || null,
          profileImageUrl: pic || null,
        };
      })
      .filter(Boolean);
    res.json({ success: true, recent });
  } catch (err) {
    console.error('GET /api/search/users/recent error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/search/users/recent - body: { user_email, target_subscription_id }
// Upserts a row so the same target bubbles to the top on re-search.
app.post('/api/search/users/recent', async (req, res) => {
  try {
    const userSubId = await resolveSubscriptionIdByEmail(req.body?.user_email);
    if (!userSubId) {
      return res.status(400).json({ success: false, error: 'user_email invalid or not a subscription' });
    }
    const targetId =
      req.body?.target_subscription_id != null
        ? String(req.body.target_subscription_id).trim()
        : '';
    if (!targetId || !CHAT_UUID_RE.test(targetId)) {
      return res.status(400).json({ success: false, error: 'target_subscription_id (UUID) required' });
    }
    if (targetId === userSubId) {
      return res.json({ success: true, skipped: true });
    }
    const now = new Date().toISOString();
    const { error: upsertErr } = await supabase
      .from('user_search_history')
      .upsert(
        {
          user_subscription_id: userSubId,
          target_subscription_id: targetId,
          updated_at: now,
        },
        { onConflict: 'user_subscription_id,target_subscription_id' },
      );
    if (upsertErr) {
      if (upsertErr.code === '42P01' || (upsertErr.message || '').toLowerCase().includes('user_search_history')) {
        return res.status(503).json({
          success: false,
          error: 'Run migration-user-search-history.sql in Supabase SQL Editor.',
          code: 'SCHEMA_MIGRATION_NEEDED',
        });
      }
      return res.status(500).json({ success: false, error: upsertErr.message });
    }
    res.json({ success: true });
  } catch (err) {
    console.error('POST /api/search/users/recent error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// DELETE /api/search/users/recent?user_email=...  → clears all recent searches for that user.
app.delete('/api/search/users/recent', async (req, res) => {
  try {
    const userSubId = await resolveSubscriptionIdByEmail(
      req.query.user_email || req.body?.user_email,
    );
    if (!userSubId) {
      return res.status(400).json({ success: false, error: 'user_email invalid or not a subscription' });
    }
    const { error } = await supabase
      .from('user_search_history')
      .delete()
      .eq('user_subscription_id', userSubId);
    if (error) {
      if (error.code === '42P01' || (error.message || '').toLowerCase().includes('user_search_history')) {
        return res.status(503).json({
          success: false,
          error: 'Run migration-user-search-history.sql in Supabase SQL Editor.',
          code: 'SCHEMA_MIGRATION_NEEDED',
        });
      }
      return res.status(500).json({ success: false, error: error.message });
    }
    res.json({ success: true });
  } catch (err) {
    console.error('DELETE /api/search/users/recent error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== LISTING BOOST ENDPOINTS ====================

/** Monthly boost quota per subscription. */
const BOOST_MONTHLY_QUOTA = 1;
/** Boost duration in hours. */
const BOOST_DURATION_HOURS = 24;

/** Start of the current calendar month in UTC as ISO string. */
function currentMonthStartIso() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

/**
 * All subscription UUIDs for an email (one email can have multiple accounts:
 * user + broker + company, etc.). Used for ownership checks.
 */
async function resolveSubscriptionIdsByEmail(emailRaw) {
  const email = normEmail(emailRaw);
  if (!email) return [];
  const { data, error } = await supabase
    .from('subscriptions')
    .select('id')
    .ilike('email', email);
  if (error) {
    console.warn('resolveSubscriptionIdsByEmail:', error.message || error);
    return [];
  }
  return [...new Set((data || []).map(r => String(r.id).trim()).filter(Boolean))];
}

/** First subscription id for an email (legacy helpers). Prefer resolveSubscriptionIdsByEmail for authz. */
async function resolveSubscriptionIdByEmail(emailRaw) {
  const ids = await resolveSubscriptionIdsByEmail(emailRaw);
  return ids[0] || null;
}

/** True if ad.subscription_id or ad.owner_id is in the caller's subscription id set. */
function listingOwnedBySubscriptionIds(ad, subscriptionIds) {
  if (!ad || !subscriptionIds?.length) return false;
  const idSet = new Set(subscriptionIds.map(id => String(id).trim()).filter(Boolean));
  const sub = ad.subscription_id != null ? String(ad.subscription_id).trim() : '';
  const owner = ad.owner_id != null ? String(ad.owner_id).trim() : '';
  return (sub && idSet.has(sub)) || (owner && idSet.has(owner));
}

// GET /api/listings/boost-quota?user_email=...
// Returns current month's boost usage/remaining for the caller.
app.get('/api/listings/boost-quota', async (req, res) => {
  try {
    const subscriptionIds = await resolveSubscriptionIdsByEmail(req.query.user_email);
    if (!subscriptionIds.length) {
      return res.status(400).json({ success: false, error: 'user_email invalid or not a subscription' });
    }
    const monthStart = currentMonthStartIso();
    const { count, error } = await supabase
      .from('listing_boosts')
      .select('id', { count: 'exact', head: true })
      .in('subscription_id', subscriptionIds)
      .gte('created_at', monthStart);
    if (error) {
      if (error.code === '42P01' || (error.message || '').toLowerCase().includes('listing_boosts')) {
        return res.status(503).json({
          success: false,
          error: 'Run migration-listing-boosts.sql in Supabase SQL Editor.',
          code: 'SCHEMA_MIGRATION_NEEDED',
        });
      }
      return res.status(500).json({ success: false, error: error.message });
    }
    const used = count || 0;
    res.json({
      success: true,
      quota: BOOST_MONTHLY_QUOTA,
      used,
      remaining: Math.max(0, BOOST_MONTHLY_QUOTA - used),
      duration_hours: BOOST_DURATION_HOURS,
    });
  } catch (err) {
    console.error('GET /api/listings/boost-quota error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/listings/:id/boost - mark the listing as boosted for BOOST_DURATION_HOURS.
// Body: { user_email }. Enforces BOOST_MONTHLY_QUOTA per subscription per calendar month.
app.post('/api/listings/:id/boost', async (req, res) => {
  try {
    const adId = req.params.id;
    if (!adId) return res.status(400).json({ success: false, error: 'Listing id required' });
    const subscriptionIds = await resolveSubscriptionIdsByEmail(req.body?.user_email);
    if (!subscriptionIds.length) {
      return res.status(400).json({ success: false, error: 'user_email invalid or not a subscription' });
    }

    const { data: existingAd, error: adErr } = await supabase
      .from('ads')
      .select('id, subscription_id, owner_id, status, is_frozen')
      .eq('id', adId)
      .maybeSingle();
    if (adErr) return res.status(500).json({ success: false, error: adErr.message });
    if (!existingAd) return res.status(404).json({ success: false, error: 'המודעה לא נמצאה' });
    if (!listingOwnedBySubscriptionIds(existingAd, subscriptionIds)) {
      return res.status(403).json({ success: false, error: 'אין הרשאה להקפיץ מודעה זו' });
    }
    const lockError = await accountLock.lockErrorFor(existingAd.subscription_id);
    if (lockError) return res.status(402).json(lockError);
    if (String(existingAd.status || '') !== 'published') {
      return res.status(400).json({ success: false, error: 'אפשר להקפיץ רק מודעה שפורסמה' });
    }
    if (existingAd.is_frozen === true) {
      return res.status(400).json({ success: false, error: 'אי אפשר להקפיץ מודעה מוקפאת' });
    }
    const ownerSubscriptionId =
      subscriptionIds.find(id => id === String(existingAd.subscription_id || '').trim()) ||
      subscriptionIds.find(id => id === String(existingAd.owner_id || '').trim()) ||
      subscriptionIds[0];

    const monthStart = currentMonthStartIso();
    const { count, error: countErr } = await supabase
      .from('listing_boosts')
      .select('id', { count: 'exact', head: true })
      .in('subscription_id', subscriptionIds)
      .gte('created_at', monthStart);
    if (countErr) {
      if (countErr.code === '42P01' || (countErr.message || '').toLowerCase().includes('listing_boosts')) {
        return res.status(503).json({
          success: false,
          error: 'Run migration-listing-boosts.sql in Supabase SQL Editor.',
          code: 'SCHEMA_MIGRATION_NEEDED',
        });
      }
      return res.status(500).json({ success: false, error: countErr.message });
    }
    const used = count || 0;
    if (used >= BOOST_MONTHLY_QUOTA) {
      return res.status(429).json({
        success: false,
        error: 'עברת את המכסה של ההקפצות החודש',
        code: 'QUOTA_EXCEEDED',
        quota: BOOST_MONTHLY_QUOTA,
        used,
        remaining: 0,
      });
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + BOOST_DURATION_HOURS * 60 * 60 * 1000);

    const { error: boostErr } = await supabase.from('listing_boosts').insert({
      subscription_id: ownerSubscriptionId,
      ad_id: adId,
      expires_at: expiresAt.toISOString(),
    });
    if (boostErr) {
      return res.status(500).json({ success: false, error: boostErr.message });
    }

    const { data: ad, error: updateErr } = await supabase
      .from('ads')
      .update({ boost_expires_at: expiresAt.toISOString() })
      .eq('id', adId)
      .select('id, boost_expires_at')
      .single();
    if (updateErr) {
      if (updateErr.code === 'PGRST204' && (updateErr.message || '').includes('boost_expires_at')) {
        return res.status(503).json({
          success: false,
          error: 'Run migration-listing-boosts.sql in Supabase SQL Editor.',
          code: 'SCHEMA_MIGRATION_NEEDED',
        });
      }
      return res.status(500).json({ success: false, error: updateErr.message });
    }

    res.json({
      success: true,
      listing: ad,
      boost_expires_at: expiresAt.toISOString(),
      quota: BOOST_MONTHLY_QUOTA,
      used: used + 1,
      remaining: Math.max(0, BOOST_MONTHLY_QUOTA - (used + 1)),
    });
  } catch (err) {
    console.error('POST /api/listings/:id/boost error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== FILE UPLOAD ENDPOINTS ====================

// Chat images / voice / documents: bucket "chat" (public read recommended for getPublicUrl)
app.post('/api/chat/upload-media', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No file provided. Use form field name "file".' });
    }
    if (!supabaseKey || supabaseKey.includes('YOUR_SERVICE_ROLE_KEY_HERE')) {
      return res.status(503).json({ success: false, error: 'Server upload not configured.' });
    }
    const mime = (req.file.mimetype || '').toLowerCase();
    if (!isAllowedChatUploadMime(mime)) {
      return res.status(400).json({ success: false, error: 'File type not allowed for chat upload.' });
    }
    const fromName = (req.file.originalname || '').match(/\.([a-zA-Z0-9]+)$/)?.[1];
    const guessExt =
      mime.includes('jpeg') || mime.includes('jpg')
        ? 'jpg'
        : mime.includes('png')
          ? 'png'
          : mime.includes('webp')
            ? 'webp'
            : mime.includes('gif')
              ? 'gif'
              : mime.includes('m4a')
                ? 'm4a'
                : mime.includes('mp3')
                  ? 'mp3'
                  : mime.includes('wav')
                    ? 'wav'
                    : mime.includes('ogg')
                      ? 'ogg'
                      : mime.includes('mpeg')
                        ? 'mp3'
                        : mime.includes('mp4') && mime.startsWith('audio/')
                          ? 'm4a'
                          : mime.startsWith('video/') && mime.includes('webm')
                            ? 'webm'
                            : mime.startsWith('video/') && mime.includes('quicktime')
                              ? 'mov'
                              : mime.startsWith('video/')
                                ? 'mp4'
                          : null;
    const safeExt = String(fromName || guessExt || 'bin').replace(/[^a-zA-Z0-9]/g, '') || 'bin';
    const fileName = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}.${safeExt}`;
    const { error } = await supabase.storage
      .from('chat')
      .upload(fileName, req.file.buffer, {
        contentType: req.file.mimetype || 'application/octet-stream',
        upsert: false,
      });
    if (error) {
      console.error('Chat bucket upload error:', error);
      return res.status(500).json({
        success: false,
        error: 'Failed to upload to storage. Create a public "chat" bucket in Supabase if missing.',
        details: error.message,
      });
    }
    const { data: urlData } = supabase.storage.from('chat').getPublicUrl(fileName);
    res.json({ success: true, url: urlData.publicUrl });
  } catch (err) {
    console.error('POST /api/chat/upload-media:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Group avatar image: bucket "group-pics" (expected public read)
app.post('/api/chat/upload-group-image', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No file provided. Use form field name "file".' });
    }
    if (!supabaseKey || supabaseKey.includes('YOUR_SERVICE_ROLE_KEY_HERE')) {
      return res.status(503).json({ success: false, error: 'Server upload not configured.' });
    }
    const mime = (req.file.mimetype || '').toLowerCase();
    if (!mime.startsWith('image/')) {
      return res.status(400).json({ success: false, error: 'Only image files are allowed for group avatar.' });
    }
    const fromName = (req.file.originalname || '').match(/\.([a-zA-Z0-9]+)$/)?.[1];
    const guessExt =
      mime.includes('jpeg') || mime.includes('jpg')
        ? 'jpg'
        : mime.includes('png')
          ? 'png'
          : mime.includes('webp')
            ? 'webp'
            : mime.includes('gif')
              ? 'gif'
              : null;
    const safeExt = String(fromName || guessExt || 'jpg').replace(/[^a-zA-Z0-9]/g, '') || 'jpg';
    const fileName = `group-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.${safeExt}`;
    const { error } = await supabase.storage
      .from('group-pics')
      .upload(fileName, req.file.buffer, {
        contentType: req.file.mimetype || 'image/jpeg',
        upsert: false,
      });
    if (error) {
      console.error('Group-pics bucket upload error:', error);
      return res.status(500).json({
        success: false,
        error: 'Failed to upload to storage. Create a public "group-pics" bucket in Supabase if missing.',
        details: error.message,
      });
    }
    const { data: urlData } = supabase.storage.from('group-pics').getPublicUrl(fileName);
    return res.json({ success: true, url: urlData.publicUrl });
  } catch (err) {
    console.error('POST /api/chat/upload-group-image:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Upload profile picture to bucket profile-pics (e.g. when moving from stage 1 to stage 2)
app.post('/api/upload-profile-pic', upload.single('profilePicture'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No profile picture provided.' });
    }
    if (!supabaseKey || supabaseKey.includes('YOUR_SERVICE_ROLE_KEY_HERE')) {
      return res.status(503).json({ success: false, error: 'Server upload not configured.' });
    }
    const prepared = await prepareProfileImageUpload(req.file, {
      keepFrame: req.query.keepFrame === '1',
    });
    // Supabase storage keys must be ASCII-safe (no Hebrew/special chars)
    const rawExt = prepared.ext
      || ((req.file.originalname || '').includes('.')
        ? (req.file.originalname.match(/\.([a-zA-Z0-9]+)$/)?.[1] || 'jpg')
        : 'jpg');
    const fileName = `profile-${Date.now()}.${String(rawExt).replace(/[^a-zA-Z0-9]/g, '') || 'jpg'}`;
    const { data, error } = await supabase.storage
      .from('profile-pics')
      .upload(fileName, prepared.buffer, {
        contentType: prepared.contentType || 'image/jpeg',
        upsert: false,
      });
    if (error) {
      console.error('Profile pic upload error:', error);
      return res.status(500).json({ success: false, error: 'Failed to upload profile picture.' });
    }
    const { data: urlData } = supabase.storage.from('profile-pics').getPublicUrl(fileName);
    res.json({ success: true, url: urlData.publicUrl });
  } catch (err) {
    console.error('Upload profile pic:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/** Buckets a client may request a signed upload URL for. */
const DEFAULT_SIGNED_UPLOAD_BUCKET = 'user-pohto-video';
const SIGNED_UPLOAD_BUCKETS = new Set([DEFAULT_SIGNED_UPLOAD_BUCKET, 'chat']);

// Signed upload URL — client PUTs the file directly to Supabase
// (avoids Vercel ~4.5MB body-size limit for photos and videos).
app.post('/api/upload/signed-url', async (req, res) => {
  try {
    if (!supabaseKey || supabaseKey.includes('YOUR_SERVICE_ROLE_KEY_HERE')) {
      return res.status(503).json({
        success: false,
        error:
          'Server upload not configured. Set SUPABASE_SERVICE_ROLE_KEY in the backend .env.',
      });
    }

    const requestedBucket = req.body?.bucket ? String(req.body.bucket).trim() : '';
    const bucket = SIGNED_UPLOAD_BUCKETS.has(requestedBucket)
      ? requestedBucket
      : DEFAULT_SIGNED_UPLOAD_BUCKET;

    const folder = (req.body && req.body.folder)
      ? String(req.body.folder).replace(/[^a-zA-Z0-9/_-]/g, '')
      : 'general';
    const safeName = (req.body?.fileName || 'file.mp4')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/^_+|_+$/g, '') || 'file.mp4';
    const objectPath = `${folder}/${Date.now()}-${safeName}`;

    const { data, error } = await supabase.storage
      .from(bucket)
      .createSignedUploadUrl(objectPath);

    if (error) {
      console.error('Signed upload URL error:', error);
      return res.status(500).json({
        success: false,
        error: 'Failed to prepare upload',
        details: error.message,
      });
    }

    const { data: urlData } = supabase.storage
      .from(bucket)
      .getPublicUrl(objectPath);

    res.json({
      success: true,
      signedUrl: data.signedUrl,
      path: data.path,
      token: data.token,
      publicUrl: urlData.publicUrl,
    });
  } catch (error) {
    console.error('Error in POST /api/upload/signed-url:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to prepare upload',
    });
  }
});

// Upload file to Supabase Storage (legacy proxy — prefer /api/upload/signed-url).
// Large bodies are rejected by Vercel (~4.5MB) before this handler runs.
app.post('/api/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ 
        success: false, 
        error: 'No file provided. Ensure the form field is named "file".' 
      });
    }

    // Soft guard for local/dev; production Vercel already 413s oversized bodies.
    const maxProxyBytes = 4 * 1024 * 1024;
    if (req.file.size > maxProxyBytes) {
      return res.status(413).json({
        success: false,
        error:
          'הקובץ גדול מדי להעלאה דרך השרת. השתמשו בהעלאה ישירה (signed URL).',
      });
    }

    // Service role key is required for storage uploads; anon key will fail with RLS
    if (!supabaseKey || supabaseKey.includes('YOUR_SERVICE_ROLE_KEY_HERE')) {
      console.error('Upload failed: SUPABASE_SERVICE_ROLE_KEY is missing or still a placeholder.');
      return res.status(503).json({ 
        success: false, 
        error: 'Server upload not configured. Set SUPABASE_SERVICE_ROLE_KEY in the backend .env (Supabase Dashboard > Settings > API > service_role secret).' 
      });
    }

    const folder = (req.body && req.body.folder) ? String(req.body.folder).replace(/[^a-zA-Z0-9/_-]/g, '') : 'general';
    const safeName = (req.file.originalname || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
    const fileName = `${folder}/${Date.now()}-${safeName}`;

    const { data, error } = await supabase.storage
      .from('user-pohto-video')
      .upload(fileName, req.file.buffer, {
        contentType: req.file.mimetype || 'application/octet-stream',
        upsert: false
      });

    if (error) {
      console.error('Supabase storage upload error:', error);
      return res.status(500).json({ 
        success: false, 
        error: 'Failed to upload file',
        details: error.message 
      });
    }

    const { data: urlData } = supabase.storage
      .from('user-pohto-video')
      .getPublicUrl(fileName);

    res.json({
      success: true,
      url: urlData.publicUrl,
      fileName: fileName
    });

  } catch (error) {
    console.error('Error uploading file:', error);
    res.status(500).json({ 
      success: false, 
      error: error.message 
    });
  }
});

// Mux webhook — asset.ready / asset.errored updates HLS URLs on ads, stories, subscriptions
app.post('/api/mux/webhook', async (req, res) => {
  try {
    const signature = req.headers['mux-signature'];
    const rawBody = req.rawBody || JSON.stringify(req.body || {});
    if (
      process.env.MUX_WEBHOOK_SIGNING_SECRET &&
      !muxVideo.verifyWebhookSignature(rawBody, signature)
    ) {
      return res.status(401).json({ success: false, error: 'Invalid Mux signature' });
    }

    const event = req.body || {};
    const type = event.type || '';
    const asset = event.data || event.object || null;

    if (type.startsWith('video.asset.')) {
      await muxVideo.applyWebhookAssetEvent(supabase, asset);
    }

    res.status(200).json({ received: true });
  } catch (err) {
    console.error('POST /api/mux/webhook:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Manually (re)start Mux ingest for an existing row.
 * Body: { kind: 'ad' | 'story' | 'subscription', id: '<uuid>' }
 */
app.post('/api/mux/reprocess', async (req, res) => {
  try {
    const kind = req.body?.kind != null ? String(req.body.kind).trim() : '';
    const rowId = req.body?.id != null ? String(req.body.id).trim() : '';
    const table = muxVideo.TABLE_BY_KIND[kind];
    const urlField = muxVideo.URL_FIELD_BY_KIND[kind];
    if (!table || !urlField || !rowId) {
      return res.status(400).json({
        success: false,
        error: 'kind (ad|story|subscription) and id are required',
      });
    }

    const { data: row, error } = await supabase
      .from(table)
      .select(`id, ${urlField}`)
      .eq('id', rowId)
      .maybeSingle();

    if (error) {
      return res.status(500).json({ success: false, error: error.message });
    }
    if (!row || !row[urlField]) {
      return res.status(404).json({ success: false, error: 'Row or source video not found' });
    }

    const result = await muxVideo.startProcessing(
      supabase,
      kind,
      rowId,
      row[urlField],
    );
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('POST /api/mux/reprocess:', err);
    res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

require('./adminRoutes')(app, supabase);
registerPropertyAlertRoutes(app, supabase);
registerSupportTidioRoutes(app);

module.exports = app;

// Start server (0.0.0.0 = accept connections from any network interface, so you can access from other devices)
if (require.main === module) {
  const HOST = process.env.HOST || '0.0.0.0';
  const server = app.listen(PORT, HOST, () => {
    console.log(`Server is running on http://${HOST}:${PORT}`);
    console.log(`Supabase URL: ${process.env.SUPABASE_URL || process.env.EXPO_PUBLIC_SUPABASE_URL}`);
    if (allowSkipEmailVerificationTest()) {
      console.warn(
        '⚠️  ALLOW_SKIP_EMAIL_VERIFICATION is on — POST /api/subscription/verify-skip-test enabled (test only).',
      );
    }
  });
  server.on('error', err => {
    if (err.code === 'EADDRINUSE') {
      console.error(
        `Port ${PORT} is already in use. Stop the other process (e.g. taskkill /F /PID <pid>) or set PORT in .env.`,
      );
      process.exit(1);
    }
    throw err;
  });
}
