/**
 * Star rating of marked demo accounts. Real ratings come only from reviews; this lets one
 * demo broker show the 5-star card without invented reviews. It applies only while the
 * account's name carries the "הדגמה" mark.
 */
const DEMO_STAR_RATINGS = {
  'fa3d966a-6b3e-4871-b699-99b1b03bb190': 5, // משרד אורי ברק · הדגמה
};
const DEMO_MARK = 'הדגמה';

/** @returns {number|null} 1–5, or null when the account has no demo rating */
function demoStarRating(row) {
  const stars = DEMO_STAR_RATINGS[String(row?.id || '')];
  if (!stars) return null;
  const shownName = row.broker_office_name || row.name || row.contact_person_name || row.business_name;
  return String(shownName || '').includes(DEMO_MARK) ? stars : null;
}

module.exports = { demoStarRating };
