/**
 * Accounts opened with a free-months coupon lock when the free months end, until
 * they pay. The lock is subscriptions.payment_due_at; accounts without it never lock.
 */
const { signupPlanFor, formatMonthlyPrice } = require('./signupPlans');

const PAYMENT_EMAIL_WAIT_MS = 10 * 60 * 1000;
// Shown inside the iPhone app too, so it doesn't send anyone to pay elsewhere.
const LOCKED_MESSAGE =
  'התקופה החינמית הסתיימה והחשבון נעול. שלחנו לכם מייל עם הפרטים להמשך.';
const LOCK_COLUMNS =
  'id, email, status, subscription_type, company_plan, marketer_plan, parent_subscription_id, ' +
  'free_months, payment_due_at, payment_request_sent_at';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isLocked(subscription, now = Date.now()) {
  if (!subscription?.payment_due_at) return false;
  return new Date(subscription.payment_due_at).getTime() <= now;
}

function createAccountLock({ supabase, sendFinanceEmail }) {
  async function load(subscriptionId) {
    const id = String(subscriptionId || '').trim();
    if (!UUID_RE.test(id)) return null;
    const { data, error } = await supabase
      .from('subscriptions')
      .select(LOCK_COLUMNS)
      .eq('id', id)
      .maybeSingle();
    if (error) throw error;
    return data;
  }

  /** The error to answer with when a locked account tries to publish, otherwise null. */
  async function lockErrorFor(subscriptionId) {
    const subscription = await load(subscriptionId);
    if (!isLocked(subscription)) return null;
    return { success: false, code: 'PAYMENT_REQUIRED', error: LOCKED_MESSAGE };
  }

  function paymentRequestHtml(subscription) {
    const plan = signupPlanFor(subscription);
    const months = Number(subscription.free_months) || 0;
    return `
        <div dir="rtl" style="font-family: Arial, sans-serif; text-align: right;">
          <h2>שלום,</h2>
          <p>${months ? `${months} החודשים החינמיים שלכם` : 'התקופה החינמית שלכם'} ב-PI הסתיימו, והחשבון נעול עד לתשלום.</p>${
            plan
              ? `
          <div style="background-color: #f6f4ee; border-radius: 12px; padding: 14px 18px; margin: 20px 0;">
            <p style="margin: 0 0 6px;"><strong>התשלום עבור:</strong> ${plan.name}</p>
            <p style="margin: 0;"><strong>מחיר:</strong> ${formatMonthlyPrice(plan)}</p>
          </div>`
              : ''
          }
          <p>כדי לשלם ולפתוח את החשבון, השיבו למייל הזה ונחזור אליכם.</p>
          <p>התוכן שלכם נשמר.</p>
          <p>בברכה,<br>צוות PI</p>
        </div>
      `;
  }

  /**
   * Sends the payment email by itself once, and again only when asked, at most
   * once in ten minutes. The date is written first, so two requests send one email.
   */
  async function requestPayment(subscription, again) {
    const last = subscription.payment_request_sent_at;
    if (last && !again) return true;
    if (last && Date.now() - new Date(last).getTime() < PAYMENT_EMAIL_WAIT_MS) return true;

    let claim = supabase
      .from('subscriptions')
      .update({ payment_request_sent_at: new Date().toISOString() })
      .eq('id', subscription.id);
    claim = last
      ? claim.eq('payment_request_sent_at', last)
      : claim.is('payment_request_sent_at', null);
    const { data: claimed, error } = await claim.select('id');
    if (error) throw error;
    if (!claimed?.length) return true;

    const sent = await sendFinanceEmail({
      to: subscription.email,
      replyTo: 'finance@pi2701.com',
      subject: 'החשבון שלכם ב-PI נעול: נדרש תשלום כדי להמשיך',
      html: paymentRequestHtml(subscription),
    });
    if (!sent) {
      await supabase
        .from('subscriptions')
        .update({ payment_request_sent_at: last || null })
        .eq('id', subscription.id);
    }
    return sent;
  }

  function registerRoutes(app) {
    // Asked by the apps and the site for the signed-in account. Ids are public, so
    // the answer holds nothing personal.
    app.post('/api/subscription/lock-status', async (req, res) => {
      try {
        const subscription = await load(req.body?.subscriptionId);
        if (!isLocked(subscription)) return res.json({ success: true, locked: false });
        const emailSent = await requestPayment(subscription, req.body?.resend === true);
        const plan = signupPlanFor(subscription);
        return res.json({
          success: true,
          locked: true,
          freeMonths: Number(subscription.free_months) || null,
          planName: plan?.name || null,
          price: plan ? formatMonthlyPrice(plan) : null,
          emailSent,
        });
      } catch (err) {
        console.error('POST /api/subscription/lock-status:', err?.message || err);
        return res.status(500).json({ success: false, error: 'משהו השתבש. נסו שוב.' });
      }
    });
  }

  return { lockErrorFor, registerRoutes };
}

module.exports = { createAccountLock };
