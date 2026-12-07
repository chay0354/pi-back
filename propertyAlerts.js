/**
 * Broker opt-in: "עדכון נכסים חדשים" — a Pi chat message (no email) whenever a newly
 * published property matches the broker's criteria.
 * Columns: subscriptions.property_email_alerts (on/off), property_alert_categories,
 * property_alert_criteria (purpose, cities, rooms / price / area ranges).
 */
const fs = require('fs');
const path = require('path');

const GOLD = '#FFC40A';
const BG = '#14131B';
const CARD = '#1E1D27';
const MUTED = '#B9B6C8';
const LOGO_PATH = path.join(__dirname, 'email-assets', 'pi-logo.png');

/** Gmail dark mode lightens plain background colors; a same-color gradient keeps them dark. */
function darkBg(color) {
  return `background-color:${color};background-image:linear-gradient(${color},${color});`;
}
const CATEGORIES = [
  {id: 10, label: 'דירות'},
  {id: 1, label: 'חדש מקבלן'},
  {id: 12, label: 'יוקרה'},
  {id: 2, label: 'משרדים'},
  {id: 8, label: 'מסחר'},
  {id: 7, label: 'קרקעות'},
  {id: 5, label: 'BNB'},
  {id: 3, label: 'שותפים'},
  {id: 6, label: 'מגזר דתי'},
  {id: 4, label: 'גלובל'},
];

const ALLOWED = new Set(CATEGORIES.map(item => item.id));
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function categoryLabel(id) {
  const found = CATEGORIES.find(item => item.id === Number(id));
  return found ? found.label : '';
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isMissingColumn(error) {
  const msg = String((error && error.message) || error || '');
  return /property_email_alerts|property_alert_categories|property_alert_criteria|PGRST204|schema cache/i.test(msg);
}

function isMissingCriteriaColumn(error) {
  return /property_alert_criteria/i.test(String((error && error.message) || error || ''));
}

/* ---------- criteria ---------- */

const MAX_CITIES = 12;

function numOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(String(value).replace(/[^\d.]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function orderedRange(min, max) {
  const a = numOrNull(min);
  const b = numOrNull(max);
  if (a != null && b != null && a > b) return [b, a];
  return [a, b];
}

function normalizeCriteria(value) {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const purpose = raw.purpose === 'sale' || raw.purpose === 'rent' ? raw.purpose : null;
  const cities = [];
  (Array.isArray(raw.cities) ? raw.cities : []).forEach(item => {
    const city = String(item || '').trim().slice(0, 40);
    if (city && !cities.some(c => c.toLowerCase() === city.toLowerCase()) && cities.length < MAX_CITIES) {
      cities.push(city);
    }
  });
  const [roomsMin, roomsMax] = orderedRange(raw.roomsMin, raw.roomsMax);
  const [priceMin, priceMax] = orderedRange(raw.priceMin, raw.priceMax);
  const [areaMin, areaMax] = orderedRange(raw.areaMin, raw.areaMax);
  return {purpose, cities, roomsMin, roomsMax, priceMin, priceMax, areaMin, areaMax};
}

function adLocationBlob(ad) {
  let details = '';
  try {
    details = ad.general_details ? JSON.stringify(ad.general_details) : '';
  } catch {
    details = '';
  }
  return [ad.address, ad.land_address, ad.project_name, details]
    .map(v => String(v || ''))
    .join(' ')
    .toLowerCase();
}

function inRange(value, min, max) {
  if (min == null && max == null) return true;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return false;
  if (min != null && n < min) return false;
  if (max != null && n > max) return false;
  return true;
}

function adPrice(ad) {
  for (const v of [ad.price, ad.price_per_night, ad.budget]) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

/** Empty categories = every category. */
function adMatchesAlert(ad, categories, criteria) {
  if (!ad || isFeedPost(ad)) return false;
  const categoryId = Number(ad.category);
  if (!ALLOWED.has(categoryId)) return false;
  if (categories.length > 0 && !categories.includes(categoryId)) return false;
  const c = criteria || normalizeCriteria(null);
  if (c.purpose && String(ad.purpose || '').toLowerCase() !== c.purpose) return false;
  if (!inRange(ad.rooms, c.roomsMin, c.roomsMax)) return false;
  if (!inRange(adPrice(ad), c.priceMin, c.priceMax)) return false;
  if (!inRange(ad.area, c.areaMin, c.areaMax)) return false;
  if (c.cities.length > 0) {
    const blob = adLocationBlob(ad);
    if (!c.cities.some(city => blob.includes(city.toLowerCase()))) return false;
  }
  return true;
}

/** Short Hebrew line for the chat bubble above the shared listing card. */
function buildChatBody(ad) {
  const category = categoryLabel(ad.category);
  const purpose = purposeLabel(ad.purpose);
  const rooms = Number(ad.rooms);
  const area = Number(ad.area);
  const price = formatPrice(adPrice(ad));
  const address = String(ad.address || ad.land_address || '').trim();
  const facts = [
    [category, purpose].filter(Boolean).join(' '),
    Number.isFinite(rooms) && rooms > 0 ? `${rooms} חדרים` : '',
    Number.isFinite(area) && area > 0 ? `${area} מ״ר` : '',
    price,
    address,
  ].filter(Boolean);
  return `נכס חדש שמתאים לקריטריונים שלך עלה עכשיו${facts.length ? `\n${facts.join(' · ')}` : ''}`;
}

function normalizeCategories(value) {
  const list = Array.isArray(value) ? value : [];
  const ids = [];
  list.forEach(item => {
    const id = Number(item);
    if (ALLOWED.has(id) && !ids.includes(id)) ids.push(id);
  });
  return ids;
}

function formatPrice(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) return '';
  return `${amount.toLocaleString('he-IL')} ₪`;
}

function purposeLabel(purpose) {
  const key = String(purpose || '').toLowerCase();
  if (key === 'sale') return 'למכירה';
  if (key === 'rent') return 'להשכרה';
  return '';
}

function isFeedPost(ad) {
  return ad?.feed_post === true || ad?.feed_post === 'true' || ad?.feed_post === 't';
}

function propertyTitle(ad) {
  const name = String(ad?.project_name || '').trim();
  const address = String(ad?.address || ad?.land_address || '').trim();
  const type = String(ad?.property_type || '').trim();
  if (name) return name;
  if (address) return address;
  if (type && type.toLowerCase() !== 'post') return type;
  return 'נכס חדש';
}

function propertyImage(ad) {
  const main = String(ad?.main_image_url || '').trim();
  if (/^https:\/\//i.test(main)) return main;
  const extra = Array.isArray(ad?.additional_image_urls) ? ad.additional_image_urls : [];
  const first = extra.map(item => String(item || '').trim()).find(item => /^https:\/\//i.test(item));
  return first || '';
}

/** Supabase serves a wide crop so tall phone photos don't stretch the email. */
function emailImage(url) {
  if (!url || !url.includes('/storage/v1/object/public/')) return url;
  return `${url.replace('/storage/v1/object/public/', '/storage/v1/render/image/public/')}?width=992&height=620&resize=cover`;
}

function logoAttachments() {
  if (!fs.existsSync(LOGO_PATH)) return [];
  return [
    {
      filename: 'pi-logo.png',
      content: fs.readFileSync(LOGO_PATH),
      contentId: 'pilogo',
    },
  ];
}

/**
 * Gmail apps in dark mode recolor text. Inside these wrappers, Gmail's blend
 * modes undo that, so light text on the dark card keeps its own color.
 */
function keepColor(inner) {
  return `<div class="gm-s"><div class="gm-d">${inner}</div></div>`;
}

function buildEmailHtml(ad) {
  const title = propertyTitle(ad);
  const category = categoryLabel(ad.category) || 'נדל״ן';
  const address = String(ad.address || ad.land_address || '').trim();
  const price = formatPrice(ad.price || ad.price_per_night);
  const purpose = purposeLabel(ad.purpose);
  const rooms = Number(ad.rooms);
  const area = Number(ad.area);
  const image = emailImage(propertyImage(ad));
  const link = `https://pi-back.vercel.app/p/${encodeURIComponent(String(ad.id || ''))}`;
  const description = String(ad.description || '').trim();
  const blurb =
    description && description !== 'פוסט' && description.toLowerCase() !== 'post'
      ? description.slice(0, 160)
      : '';

  const factItems = [
    purpose ? {label: 'מטרה', value: purpose} : null,
    Number.isFinite(rooms) && rooms > 0 ? {label: 'חדרים', value: String(rooms)} : null,
    Number.isFinite(area) && area > 0 ? {label: 'שטח', value: `${area} מ״ר`} : null,
  ].filter(Boolean);
  const factCells = factItems
    .map(
      (fact, index) =>
        `<td width="${Math.floor(100 / factItems.length)}%" style="padding:16px 8px;text-align:center;${
          index > 0 ? 'border-right:1px solid #3A3848;' : ''
        }">${keepColor(
          `<div style="color:${MUTED};font-size:12px;letter-spacing:0.5px;">${escapeHtml(fact.label)}</div><div style="margin-top:6px;color:#FFFFFF;font-size:17px;font-weight:bold;">${escapeHtml(fact.value)}</div>`,
        )}</td>`,
    )
    .join('');
  const logo = fs.existsSync(LOGO_PATH);
  const ticketLabel = price ? 'המחיר' : 'קטגוריה';
  const ticketValue = price || category;

  return `<!DOCTYPE html>
<html lang="he" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="supported-color-schemes" content="dark">
<title>נכס חדש ב${escapeHtml(category)}</title>
<style>
  u + .body .gm-s { background:#000000; mix-blend-mode:screen; }
  u + .body .gm-d { background:#000000; mix-blend-mode:difference; }
</style>
</head>
<body class="body" bgcolor="${BG}" style="margin:0;padding:0;${darkBg(BG)}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${BG}" style="${darkBg(BG)}">
  <tr>
    <td align="center" bgcolor="${BG}" style="padding:28px 12px;${darkBg(BG)}">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" dir="rtl" bgcolor="${CARD}" style="max-width:560px;${darkBg(CARD)}border-radius:24px;overflow:hidden;border:1px solid #2E2C3B;font-family:Arial,Helvetica,sans-serif;text-align:right;">
        <tr>
          <td align="center" bgcolor="#000000" style="${darkBg('#000000')}padding:26px 24px 22px;">
            ${
              logo
                ? `<img src="cid:pilogo" width="132" alt="Pi 2701" style="display:block;width:132px;max-width:100%;height:auto;border:0;margin:0 auto;">`
                : keepColor(`<div style="color:${GOLD};font-size:28px;font-weight:bold;letter-spacing:2px;">PI 2701</div>`)
            }
          </td>
        </tr>
        <tr><td bgcolor="${GOLD}" style="height:4px;line-height:4px;font-size:0;${darkBg(GOLD)}">&nbsp;</td></tr>
        <tr>
          <td align="center" style="padding:30px 32px 0;">
            <table role="presentation" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td style="border:1px solid ${GOLD};border-radius:999px;padding:7px 16px;">
                  ${keepColor(`<div style="color:${GOLD};font-size:13px;font-weight:bold;letter-spacing:1px;">✦ נכס חדש עלה עכשיו</div>`)}
                </td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td style="padding:16px 32px 4px;text-align:center;">
            ${keepColor(`<h1 style="margin:0;color:#FFFFFF;font-size:30px;line-height:38px;font-weight:bold;">${escapeHtml(title)}</h1>
            <div style="margin-top:6px;color:${GOLD};font-size:17px;line-height:24px;font-weight:bold;">בקטגוריית ${escapeHtml(category)}</div>
            <p style="margin:12px 0 0;color:${MUTED};font-size:15px;line-height:24px;">עלה נכס חדש בקטגוריה שבחרתם. כל הפרטים כאן, והמודעה המלאה נפתחת בלחיצה.</p>`)}
          </td>
        </tr>
        ${
          image
            ? `<tr><td align="center" style="padding:24px 32px 0;"><img src="${escapeHtml(image)}" width="496" alt="${escapeHtml(title)}" style="display:block;width:100%;max-width:496px;height:auto;border:0;border-radius:18px;"></td></tr>`
            : ''
        }
        <tr>
          <td align="center" style="padding:24px 32px 0;">
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:400px;">
              <tr>
                <td align="center" bgcolor="#2A2618" style="border:2px dashed ${GOLD};border-radius:18px;${darkBg('#2A2618')}padding:18px 16px 20px;">
                  ${keepColor(`<div style="color:#E9D9A6;font-size:13px;letter-spacing:1px;">${escapeHtml(ticketLabel)}</div>
                  <div dir="ltr" style="margin-top:6px;color:${GOLD};font-size:36px;line-height:42px;font-weight:bold;">${escapeHtml(ticketValue)}</div>`)}
                </td>
              </tr>
            </table>
          </td>
        </tr>
        ${
          factCells
            ? `<tr><td style="padding:16px 32px 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#262433" style="${darkBg('#262433')}border-radius:16px;border:1px solid #3A3848;"><tr>${factCells}</tr></table></td></tr>`
            : ''
        }
        ${
          address || blurb
            ? `<tr><td style="padding:20px 32px 0;text-align:center;">${keepColor(`${
                address
                  ? `<div style="color:#FFFFFF;font-size:16px;line-height:24px;font-weight:bold;">📍 ${escapeHtml(address)}</div>`
                  : ''
              }${blurb ? `<div style="margin-top:6px;color:${MUTED};font-size:14px;line-height:22px;">${escapeHtml(blurb)}</div>` : ''}`)}</td></tr>`
            : ''
        }
        <tr>
          <td align="center" style="padding:26px 32px 6px;">
            <table role="presentation" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td align="center" bgcolor="${GOLD}" style="border-radius:28px;${darkBg(GOLD)}">
                  <a href="${escapeHtml(link)}" style="display:inline-block;padding:16px 60px;color:#1E1D27;font-size:17px;font-weight:bold;text-decoration:none;font-family:Arial,Helvetica,sans-serif;">צפו בנכס ←</a>
                </td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td style="padding:28px 32px 32px;text-align:center;">
            <div style="height:1px;line-height:1px;font-size:0;background:#34323F;margin-bottom:20px;">&nbsp;</div>
            ${keepColor(`<div style="color:#FFFFFF;font-size:15px;font-weight:bold;">בהצלחה!</div>
            <div style="color:${MUTED};font-size:14px;margin-top:4px;">צוות Pi 2701</div>
            <div style="color:#9A97AB;font-size:12px;line-height:18px;margin-top:14px;">המייל נשלח כי בחרתם לקבל עדכון על נכסים חדשים בקטגוריית ${escapeHtml(category)}. אפשר לכבות את זה בתפריט, בעדכון נכסים חדשים שעולים.</div>`)}
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
}

async function loadSubscribers(supabase) {
  const pageSize = 1000;
  const rows = [];
  let columns = 'id, email, property_alert_categories, property_alert_criteria';
  for (let from = 0; ; from += pageSize) {
    let {data, error} = await supabase
      .from('subscriptions')
      .select(columns)
      .eq('property_email_alerts', true)
      .eq('subscription_type', 'broker')
      .range(from, from + pageSize - 1);
    if (error && isMissingCriteriaColumn(error)) {
      columns = 'id, email, property_alert_categories';
      ({data, error} = await supabase
        .from('subscriptions')
        .select(columns)
        .eq('property_email_alerts', true)
        .eq('subscription_type', 'broker')
        .range(from, from + pageSize - 1));
    }
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return rows;
}

async function mapPool(items, limit, fn) {
  const queue = items.slice();
  const size = Math.min(limit, queue.length);
  await Promise.all(
    Array.from({length: size}, async () => {
      while (queue.length) {
        const item = queue.shift();
        await fn(item);
      }
    }),
  );
}

async function sendPropertyAlertSample(resend, to, ad) {
  const label = categoryLabel(ad && ad.category) || 'נדל״ן';
  const subject = `דוגמה · נכס חדש ב${label} · Pi 2701`;
  const html = buildEmailHtml(
    ad || {
      id: 'sample',
      category: 10,
      project_name: 'דירת דוגמה',
      address: 'תל אביב',
      price: 2500000,
      purpose: 'sale',
      rooms: 4,
      area: 110,
      description: 'זוהי דוגמה למייל עדכון על נכס חדש.',
    },
  );
  const from = process.env.EMAIL_FROM || 'onboarding@resend.dev';
  if (!resend) {
    const error = new Error('RESEND_API_KEY חסר בשרת');
    error.status = 503;
    throw error;
  }
  const result = await resend.emails.send({
    from: `Pi 2701 <${from}>`,
    to,
    subject,
    html,
    attachments: logoAttachments(),
  });
  if (result && result.error) {
    const error = new Error(result.error.message || 'שליחת המייל נכשלה');
    error.status = 502;
    throw error;
  }
  return {id: (result && (result.id || (result.data && result.data.id))) || null};
}

/**
 * After a property is published: send each broker whose alert criteria match a Pi chat
 * message from "עדכון נכסים חדשים" with the listing attached. Chat only, never email.
 * sendChat({receiverEmail, body, listingId}) is supplied by server.js (chat helpers live there).
 */
async function notifyNewPropertyChat(supabase, ad, sendChat) {
  if (!ad || !ad.id || isFeedPost(ad) || ad.status !== 'published' || ad.is_frozen === true) return;
  if (!ALLOWED.has(Number(ad.category))) return;

  let subscribers;
  try {
    subscribers = await loadSubscribers(supabase);
  } catch (error) {
    if (isMissingColumn(error)) {
      console.error('[property-alerts] columns missing; run migration-property-alert-criteria.sql');
      return;
    }
    throw error;
  }

  const creator = String(ad.creator_email || '').trim().toLowerCase();
  const seen = new Set();
  const targets = subscribers.filter(row => {
    const email = String(row.email || '').trim().toLowerCase();
    if (!email || email === creator || seen.has(email)) return false;
    const categories = normalizeCategories(row.property_alert_categories);
    if (!adMatchesAlert(ad, categories, normalizeCriteria(row.property_alert_criteria))) return false;
    seen.add(email);
    return true;
  });
  if (targets.length === 0) return;

  const body = buildChatBody(ad);
  await mapPool(targets, 4, async row => {
    const receiverEmail = String(row.email).trim().toLowerCase();
    try {
      await sendChat({receiverEmail, body, listingId: ad.id});
    } catch (error) {
      console.error('[property-alerts] chat send failed', receiverEmail, error.message || error);
    }
  });
}

/** Published ads (newest first) matching a broker's saved alert — the list under the criteria form. */
async function findMatchingAdIds(supabase, subscriptionId, {limit = 120} = {}) {
  let {data: row, error} = await supabase
    .from('subscriptions')
    .select('id, subscription_type, property_alert_categories, property_alert_criteria')
    .eq('id', subscriptionId)
    .maybeSingle();
  if (error && isMissingCriteriaColumn(error)) {
    ({data: row, error} = await supabase
      .from('subscriptions')
      .select('id, subscription_type, property_alert_categories')
      .eq('id', subscriptionId)
      .maybeSingle());
  }
  if (error || !row || row.subscription_type !== 'broker') return [];
  const categories = normalizeCategories(row.property_alert_categories);
  const criteria = normalizeCriteria(row.property_alert_criteria);

  let query = supabase
    .from('ads')
    .select(
      'id, category, purpose, rooms, area, price, price_per_night, budget, address, land_address, project_name, general_details, feed_post, description, property_type, is_frozen, is_archived, subscription_id',
    )
    .eq('status', 'published')
    .order('created_at', {ascending: false})
    .limit(1500);
  if (categories.length > 0) query = query.in('category', categories);
  const {data: ads, error: adsError} = await query;
  if (adsError) throw adsError;
  return (ads || [])
    .filter(ad => ad.is_frozen !== true && ad.is_archived !== true)
    .filter(ad => String(ad.subscription_id || '') !== String(subscriptionId))
    .filter(ad => adMatchesAlert(ad, categories, criteria))
    .slice(0, limit)
    .map(ad => ad.id);
}

function registerPropertyAlertRoutes(app, supabase) {
  app.get('/api/property-alerts', async (req, res) => {
    const subscriptionId = String(req.query.subscriptionId || '').trim();
    if (!UUID_RE.test(subscriptionId)) {
      return res.status(400).json({success: false, error: 'מזהה משתמש לא תקין'});
    }
    let {data, error} = await supabase
      .from('subscriptions')
      .select('id, subscription_type, email, property_email_alerts, property_alert_categories, property_alert_criteria')
      .eq('id', subscriptionId)
      .maybeSingle();
    if (error && isMissingCriteriaColumn(error)) {
      ({data, error} = await supabase
        .from('subscriptions')
        .select('id, subscription_type, email, property_email_alerts, property_alert_categories')
        .eq('id', subscriptionId)
        .maybeSingle());
    }
    if (error) {
      if (isMissingColumn(error)) {
        return res.json({
          success: true,
          enabled: false,
          categories: [],
          criteria: normalizeCriteria(null),
          options: CATEGORIES,
          schemaReady: false,
        });
      }
      return res.status(500).json({success: false, error: error.message});
    }
    if (!data || data.subscription_type !== 'broker') {
      return res.status(404).json({success: false, error: 'ההתראות זמינות למתווכים'});
    }
    res.json({
      success: true,
      enabled: data.property_email_alerts === true,
      categories: normalizeCategories(data.property_alert_categories),
      criteria: normalizeCriteria(data.property_alert_criteria),
      email: data.email || '',
      options: CATEGORIES,
      schemaReady: true,
    });
  });

  app.put('/api/property-alerts', async (req, res) => {
    const subscriptionId = String((req.body && req.body.subscriptionId) || '').trim();
    if (!UUID_RE.test(subscriptionId)) {
      return res.status(400).json({success: false, error: 'מזהה משתמש לא תקין'});
    }
    const enabled = req.body && req.body.enabled === true;
    const categories = normalizeCategories(req.body && req.body.categories);
    const criteria = normalizeCriteria(req.body && req.body.criteria);
    const {data: existing, error: readError} = await supabase
      .from('subscriptions')
      .select('id, subscription_type')
      .eq('id', subscriptionId)
      .maybeSingle();
    if (readError) return res.status(500).json({success: false, error: readError.message});
    if (!existing || existing.subscription_type !== 'broker') {
      return res.status(404).json({success: false, error: 'ההתראות זמינות למתווכים'});
    }
    let {error} = await supabase
      .from('subscriptions')
      .update({
        property_email_alerts: enabled,
        property_alert_categories: categories,
        property_alert_criteria: criteria,
      })
      .eq('id', subscriptionId);
    if (error && isMissingCriteriaColumn(error)) {
      ({error} = await supabase
        .from('subscriptions')
        .update({property_email_alerts: enabled, property_alert_categories: categories})
        .eq('id', subscriptionId));
    }
    if (error) {
      if (isMissingColumn(error)) {
        return res.status(503).json({
          success: false,
          error: 'השרת עדיין בלי עמודות ההתראות. צריך להריץ את המיגרציה בסופאבייס.',
        });
      }
      return res.status(500).json({success: false, error: error.message});
    }
    res.json({success: true, enabled, categories, criteria});
  });
}

module.exports = {
  CATEGORIES,
  registerPropertyAlertRoutes,
  notifyNewPropertyChat,
  findMatchingAdIds,
  adMatchesAlert,
  normalizeCriteria,
  sendPropertyAlertSample,
  buildEmailHtml,
};
