'use strict';

/**
 * Narrow filter for clearly offensive text in public content (listings, posts,
 * comments, reviews, stories, group names). Whole words only, so ordinary Hebrew
 * ("מזונות", "בטון מזוין") is not blocked. Private chat is not
 * filtered; it is covered by report and block.
 */
const CONTENT_BLOCKED_MESSAGE =
  'הטקסט כולל תוכן פוגעני שאינו מותר באפליקציה. נא לתקן ולנסות שוב.';

const HEBREW_TERMS = [
  'זונה',
  'זונות',
  'בן זונה',
  'בת זונה',
  'בני זונות',
  'שרמוטה',
  'שרמוטות',
  'כוסאמק',
  'כוס אמק',
  'כוס אמא שלך',
  'כוס אמו',
  'כוס אמה',
  'מניאק',
  'מניאקים',
  'תזדיין',
  'תזדייני',
  'תזדיינו',
  'להזדיין',
  'מזדיין',
  'מזדיינת',
  'קוקסינל',
  'ערבוש',
  'ערבושים',
  'פורנו',
  'מוות לערבים',
  'מוות ליהודים',
  'היטלר צדק',
];

const LATIN_TERMS = [
  'fuck',
  'fucks',
  'fucked',
  'fucker',
  'fuckers',
  'fucking',
  'motherfucker',
  'motherfuckers',
  'bitch',
  'bitches',
  'whore',
  'whores',
  'slut',
  'sluts',
  'cunt',
  'cunts',
  'nigger',
  'niggers',
  'faggot',
  'faggots',
  'porn',
  'porno',
];

function normalizeText(value) {
  return String(value || '')
    .normalize('NFKC')
    .replace(/[\u0591-\u05C7\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '')
    .toLowerCase()
    .replace(/(\p{L})\1{2,}/gu, '$1')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// ה/ו/ש are common one-letter prefixes. מ/ב/ל/כ are left out on purpose:
// "מזונות" is alimony, not an insult.
const BLOCKED_RE = new RegExp(
  `(?:^| )(?:[והש]{0,2}(?:${HEBREW_TERMS.join('|')})|(?:${LATIN_TERMS.join('|')}))(?= |$)`,
  'u',
);

function hasOffensiveText(...values) {
  return values.some(value => {
    if (value == null) return false;
    if (Array.isArray(value)) return hasOffensiveText(...value);
    return BLOCKED_RE.test(normalizeText(value));
  });
}

module.exports = {hasOffensiveText, CONTENT_BLOCKED_MESSAGE};
