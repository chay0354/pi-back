/**
 * Price list per month in shekels, VAT included (2026-12-28), for the email that will carry the
 * payment link. Plan ids are the ones the sign-up saves on the account.
 */
const COMPANY_PLANS = {
  projects5: { name: 'מנוי לחברות, עד 5 פרויקטים', monthlyPrice: 6700 },
  projects10: { name: 'מנוי לחברות, עד 10 פרויקטים', monthlyPrice: 12000 },
  multi: { name: 'מנוי לחברות, פאי מולטי ללא הגבלת פרויקטים', monthlyPrice: 18200 },
};
const MARKETER_PLANS = {
  single: { name: 'מנוי למשווק פרויקטים יחיד, עד 5 פרויקטים', monthlyPrice: 6700 },
  team5: {
    name: 'מנוי למשווקי פרויקטים, עד 5 משווקים ועד 10 פרויקטים',
    monthlyPrice: 12000,
  },
  team10: {
    name: 'מנוי למשווקי פרויקטים, צוות של עד 10 משווקים ללא הגבלת פרויקטים',
    monthlyPrice: 18200,
  },
};
const BROKER_PLAN = {
  name: 'מנוי למתווכים, עד 65 נכסים (מכירה והשכרה)',
  monthlyPrice: 2701,
};
const BUSINESS_PLAN = { name: 'מנוי לעסקים', monthlyPrice: 2701 };
const PROFESSIONAL_PLAN = {
  name: 'מנוי לבעלי מקצוע, פרופיל ופרסום פוסטים',
  monthlyPrice: 626,
};

/** The plan an account signed up for, or null when it has none on the price list. */
function signupPlanFor(subscription) {
  switch (subscription?.subscription_type) {
    case 'company':
      return COMPANY_PLANS[subscription.company_plan] || null;
    case 'project_marketer':
      // Marketers who joined an agency are part of its plan.
      if (subscription.parent_subscription_id) return null;
      return MARKETER_PLANS[subscription.marketer_plan] || null;
    case 'broker':
      return BROKER_PLAN;
    case 'business':
      return BUSINESS_PLAN;
    case 'professional':
      return PROFESSIONAL_PLAN;
    default:
      return null;
  }
}

function formatMonthlyPrice(plan) {
  return `${plan.monthlyPrice.toLocaleString('en-US')} ₪ לחודש, כולל מע"מ`;
}

module.exports = { signupPlanFor, formatMonthlyPrice };
