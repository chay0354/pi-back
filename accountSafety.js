'use strict';

/**
 * Account deletion, user blocking and moderation e-mails.
 * Requests here are not trusted by account id alone: deleting an account needs
 * the password, a fresh Apple sign-in, or a code sent to the account's e-mail.
 */
const crypto = require('crypto');
const {deleteAccount} = require('./accountDeletion');
const {revokeAppleSignIn} = require('./appleRevoke');
const {sendSystemEmail} = require('./systemMail');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DELETE_CODE_TTL_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const MODERATION_EMAIL_FALLBACK = 'info@pi2701.com';

const escapeHtml = value =>
  String(value ?? '').replace(
    /[&<>"']/g,
    c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c],
  );

function displayNameOf(sub) {
  return (
    [sub?.business_name, sub?.name, sub?.broker_office_name, sub?.contact_person_name]
      .map(v => String(v || '').trim())
      .find(Boolean) || 'משתמש'
  );
}

function createAccountSafety({supabase, resend, codeSecret, verifyPassword, verifyAppleIdToken}) {
  const codeKey = crypto
    .createHash('sha256')
    .update(`account-delete-code:${codeSecret || ''}`)
    .digest();
  const attempts = new Map();

  const sign = (id, code, exp) =>
    crypto.createHmac('sha256', codeKey).update(`${id}|${code}|${exp}`).digest('hex');

  function makeToken(id, code) {
    const x = Date.now() + DELETE_CODE_TTL_MS;
    return Buffer.from(JSON.stringify({i: id, x, s: sign(id, code, x)})).toString('base64url');
  }

  function codeError(id, code, token) {
    let payload = null;
    try {
      payload = JSON.parse(Buffer.from(String(token || ''), 'base64url').toString('utf8'));
    } catch (_) {
      /* handled below */
    }
    if (!payload || payload.i !== id || !Number.isFinite(payload.x)) {
      return 'קוד האימות אינו תקין. בקשו קוד חדש.';
    }
    if (Date.now() > payload.x) return 'פג תוקף הקוד. בקשו קוד חדש.';
    const expected = Buffer.from(sign(id, String(code).replace(/\D/g, ''), payload.x), 'hex');
    const given = Buffer.from(String(payload.s || ''), 'hex');
    return expected.length === given.length && crypto.timingSafeEqual(expected, given)
      ? null
      : 'קוד האימות שגוי';
  }

  /** At most five wrong tries per account in 15 minutes. */
  /** At most 3 deletion codes per account in 15 minutes (per server instance). */
  const codesSent = new Map();
  function tooManyCodes(id) {
    const now = Date.now();
    const recent = (codesSent.get(id) || []).filter(at => now - at < DELETE_CODE_TTL_MS);
    if (recent.length >= 3) return true;
    codesSent.set(id, [...recent, now]);
    return false;
  }

  function tooManyAttempts(id) {
    const entry = attempts.get(id);
    return Boolean(entry && entry.until > Date.now() && entry.count >= MAX_ATTEMPTS);
  }
  function countFailure(id) {
    const entry = attempts.get(id);
    if (entry && entry.until > Date.now()) entry.count += 1;
    else attempts.set(id, {count: 1, until: Date.now() + DELETE_CODE_TTL_MS});
  }

  async function sendMail({to, subject, html, replyTo, internal = false}) {
    if (!resend) return false;
    try {
      const message = {to, subject, html, ...(replyTo ? {replyTo} : {})};
      // Reports go to info@ itself, so they keep the regular sender: from info@ to
      // info@ would look like a message the mailbox sent to itself.
      const result = internal
        ? await resend.emails.send({
            from: process.env.EMAIL_FROM || 'onboarding@resend.dev',
            ...message,
          })
        : await sendSystemEmail(resend, message);
      if (result?.error) throw new Error(result.error.message || 'rejected');
      return true;
    } catch (err) {
      console.error('[account-safety] mail:', err.message);
      return false;
    }
  }

  /** Reports and blocks reach a person, not only the database. */
  function notifyModerators(subject, rows, replyTo) {
    const body = rows
      .filter(([, value]) => value != null && String(value).trim() !== '')
      .map(([label, value]) => `<p><b>${escapeHtml(label)}:</b> ${escapeHtml(value)}</p>`)
      .join('');
    return sendMail({
      internal: true,
      to: process.env.MODERATION_EMAIL || MODERATION_EMAIL_FALLBACK,
      subject,
      html: `<div dir="rtl" style="font-family: Arial, sans-serif; text-align: right;">${body}</div>`,
      replyTo,
    });
  }

  async function findSubscription(id) {
    if (!UUID_RE.test(String(id || '').trim())) return null;
    const {data, error} = await supabase
      .from('subscriptions')
      .select('*')
      .eq('id', String(id).trim())
      .maybeSingle();
    if (error) throw error;
    return data;
  }

  /** Chat knows people by e-mail, everything else by account id. */
  async function resolveSubscription(ref) {
    const value = String(ref || '').trim().toLowerCase();
    if (!value) return null;
    if (UUID_RE.test(value)) return findSubscription(value);
    const {data, error} = await supabase
      .from('subscriptions')
      .select('*')
      .eq('email', value)
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    return data;
  }

  /** People this account blocked, as chat/comment refs (id and e-mail). */
  async function blockedRefsFor(ref) {
    const refs = new Set();
    try {
      const me = await resolveSubscription(ref);
      if (!me) return refs;
      const {data, error} = await supabase
        .from('user_blocks')
        .select('blocked_subscription_id')
        .eq('blocker_subscription_id', me.id);
      if (error) throw error;
      const ids = (data || []).map(r => r.blocked_subscription_id);
      if (!ids.length) return refs;
      const {data: subs} = await supabase
        .from('subscriptions')
        .select('id, email')
        .in('id', ids);
      ids.forEach(id => refs.add(String(id).toLowerCase()));
      (subs || []).forEach(s => s.email && refs.add(String(s.email).trim().toLowerCase()));
    } catch (err) {
      console.warn('[blocks] lookup:', err.message);
    }
    return refs;
  }

  /** Either side blocking the other stops direct messages both ways. */
  async function isBlockedBetween(refA, refB) {
    try {
      const [a, b] = await Promise.all([resolveSubscription(refA), resolveSubscription(refB)]);
      if (!a || !b) return false;
      const {data, error} = await supabase
        .from('user_blocks')
        .select('id')
        .or(
          `and(blocker_subscription_id.eq.${a.id},blocked_subscription_id.eq.${b.id}),` +
            `and(blocker_subscription_id.eq.${b.id},blocked_subscription_id.eq.${a.id})`,
        )
        .limit(1);
      if (error) throw error;
      return Boolean(data?.length);
    } catch (err) {
      console.warn('[blocks] check:', err.message);
      return false;
    }
  }

  /** Group members who blocked the sender don't get a push for the message. */
  async function withoutBlockersOf(senderRef, memberEmails) {
    try {
      const sender = await resolveSubscription(senderRef);
      if (!sender) return memberEmails;
      const {data, error} = await supabase
        .from('user_blocks')
        .select('blocker_subscription_id')
        .eq('blocked_subscription_id', sender.id);
      if (error) throw error;
      if (!data?.length) return memberEmails;
      const {data: subs} = await supabase
        .from('subscriptions')
        .select('email')
        .in('id', data.map(r => r.blocker_subscription_id));
      const blockers = new Set((subs || []).map(s => String(s.email || '').trim().toLowerCase()));
      return memberEmails.filter(email => !blockers.has(email));
    } catch (err) {
      console.warn('[blocks] push filter:', err.message);
      return memberEmails;
    }
  }

  function registerRoutes(app) {
    const route = handler => async (req, res) => {
      try {
        await handler(req, res);
      } catch (err) {
        console.error(`${req.method} ${req.path}:`, err.message);
        res.status(500).json({success: false, error: 'משהו השתבש. נסו שוב.'});
      }
    };
    const fail = (res, status, error, code) =>
      res.status(status).json({success: false, error, ...(code ? {code} : {})});

    // Step 1: how this account proves it is the owner. Sends the e-mail code when needed.
    app.post('/api/account/delete/start', route(async (req, res) => {
      const {subscription_id: id, apple_available: appleAvailable, use_code: useCode} =
        req.body || {};
      const sub = await findSubscription(id);
      if (!sub) return fail(res, 404, 'החשבון לא נמצא');
      if (!useCode && sub.apple_user_id && appleAvailable) {
        return res.json({success: true, method: 'apple'});
      }
      if (!useCode && sub.password_hash) return res.json({success: true, method: 'password'});

      if (tooManyCodes(sub.id)) {
        return fail(res, 429, 'נשלחו כבר כמה קודים. נסו שוב בעוד 15 דקות.');
      }
      const code = crypto.randomInt(100000, 1000000).toString();
      const sent = await sendMail({
        to: sub.email,
        subject: 'קוד אימות - מחיקת חשבון ב-PI',
        html: `
          <div dir="rtl" style="font-family: Arial, sans-serif; text-align: right;">
            <h2>שלום,</h2>
            <p>התקבלה בקשה למחוק את החשבון שלך ב-PI. קוד האימות הוא:</p>
            <div style="background-color: #f0f0f0; padding: 20px; text-align: center; font-size: 32px; font-weight: bold; margin: 20px 0; border-radius: 8px;">${code}</div>
            <p>הקוד תקף ל-15 דקות. אחרי הזנתו החשבון וכל התוכן שלו יימחקו לצמיתות.</p>
            <p>אם לא ביקשת למחוק את החשבון, אין צורך לעשות דבר. אל תמסרו את הקוד לאיש.</p>
            <p>בברכה,<br>צוות PI</p>
          </div>`,
      });
      if (!sent) return fail(res, 502, 'לא הצלחנו לשלוח את הקוד למייל. נסו שוב מאוחר יותר.');
      return res.json({success: true, method: 'code', token: makeToken(sub.id, code)});
    }));

    // Step 2: check the proof and delete everything.
    app.post('/api/account/delete/confirm', route(async (req, res) => {
      const body = req.body || {};
      const sub = await findSubscription(body.subscription_id);
      if (!sub) return fail(res, 404, 'החשבון לא נמצא');
      if (tooManyAttempts(sub.id)) {
        return fail(res, 429, 'יותר מדי ניסיונות. נסו שוב בעוד 15 דקות.');
      }

      let error = null;
      let appleClientId = null;
      if (body.identity_token) {
        try {
          const apple = await verifyAppleIdToken(body.identity_token);
          if (!sub.apple_user_id || apple.sub !== sub.apple_user_id) {
            error = 'חשבון Apple שנבחר אינו החשבון שאיתו נרשמתם';
          } else {
            appleClientId = apple.clientId;
          }
        } catch (_) {
          error = 'האימות מול Apple נכשל. נסו שוב.';
        }
      } else if (body.code) {
        error = codeError(sub.id, body.code, body.token);
      } else if (body.password && sub.password_hash) {
        if (!verifyPassword(String(body.password), sub.password_hash)) error = 'הסיסמה שגויה';
      } else {
        return fail(res, 400, 'נדרש אימות לפני מחיקת החשבון');
      }
      if (error) {
        countFailure(sub.id);
        return fail(res, 401, error);
      }

      if (appleClientId) {
        await revokeAppleSignIn({
          authorizationCode: body.authorization_code,
          clientId: appleClientId,
        });
      }
      await deleteAccount(supabase, sub);
      attempts.delete(sub.id);
      return res.json({success: true});
    }));

    app.get('/api/blocks', route(async (req, res) => {
      const me = await findSubscription(req.query.subscription_id);
      if (!me) return fail(res, 404, 'החשבון לא נמצא');
      const {data, error} = await supabase
        .from('user_blocks')
        .select('blocked_subscription_id, created_at')
        .eq('blocker_subscription_id', me.id)
        .order('created_at', {ascending: false});
      if (error) throw error;
      const ids = (data || []).map(r => r.blocked_subscription_id);
      const {data: subs, error: subsErr} = ids.length
        ? await supabase
            .from('subscriptions')
            .select(
              'id, name, business_name, broker_office_name, contact_person_name, profile_picture_url, company_logo_url',
            )
            .in('id', ids)
        : {data: []};
      if (subsErr) throw subsErr;
      const byId = new Map((subs || []).map(s => [s.id, s]));
      return res.json({
        success: true,
        blocks: ids
          .filter(id => byId.has(id))
          .map(id => ({
            subscription_id: id,
            name: displayNameOf(byId.get(id)),
            image_url: byId.get(id).profile_picture_url || byId.get(id).company_logo_url || null,
          })),
      });
    }));

    // blocked: account id, or the e-mail that chat uses.
    app.post('/api/blocks', route(async (req, res) => {
      const me = await findSubscription(req.body?.subscription_id);
      if (!me) return fail(res, 401, 'יש להתחבר כדי לחסום משתמש');
      const other = await resolveSubscription(req.body?.blocked);
      if (!other) return fail(res, 404, 'המשתמש לא נמצא');
      if (other.id === me.id) return fail(res, 400, 'אי אפשר לחסום את עצמך');
      const {data: added, error} = await supabase
        .from('user_blocks')
        .upsert(
          {blocker_subscription_id: me.id, blocked_subscription_id: other.id},
          {onConflict: 'blocker_subscription_id,blocked_subscription_id', ignoreDuplicates: true},
        )
        .select('id');
      if (error) throw error;
      // A blocked person stops following, and is no longer followed.
      await supabase
        .from('user_follows')
        .delete()
        .or(
          `and(follower_subscription_id.eq.${me.id},following_subscription_id.eq.${other.id}),` +
            `and(follower_subscription_id.eq.${other.id},following_subscription_id.eq.${me.id})`,
        );
      if (added?.length) {
        await notifyModerators('PI: משתמש נחסם', [
          ['נחסם', `${displayNameOf(other)} (${other.id})`],
          ['על ידי', `${displayNameOf(me)} (${me.id})`],
        ]);
      }
      return res.json({success: true, blocked_subscription_id: other.id});
    }));

    app.post('/api/blocks/remove', route(async (req, res) => {
      const me = await findSubscription(req.body?.subscription_id);
      const other = await resolveSubscription(req.body?.blocked);
      if (!me || !other) return fail(res, 404, 'המשתמש לא נמצא');
      const {error} = await supabase
        .from('user_blocks')
        .delete()
        .eq('blocker_subscription_id', me.id)
        .eq('blocked_subscription_id', other.id);
      if (error) throw error;
      return res.json({success: true, blocked_subscription_id: other.id});
    }));
  }

  return {
    registerRoutes,
    notifyModerators,
    blockedRefsFor,
    isBlockedBetween,
    withoutBlockersOf,
    resolveSubscription,
  };
}

module.exports = {createAccountSafety, displayNameOf};
