'use strict';

/**
 * Optional 3D tour / visualization link on company project listings
 * (ads.general_details.virtual_tour_url). Same rules as the app and website.
 */
const MAX_URL_LENGTH = 2048;

/** Returns '' when empty, null when invalid, otherwise a clean https URL. */
function normalizeVirtualTourUrl(input) {
  let s = String(input == null ? '' : input).trim();
  if (!s) return '';
  const iframeSrc = s.match(/<iframe[^>]*\ssrc\s*=\s*["']([^"']+)["']/i);
  if (iframeSrc) s = iframeSrc[1].trim();
  s = s.replace(/&amp;/gi, '&');
  if (s.startsWith('//')) s = `https:${s}`;
  if (/^http:\/\//i.test(s)) s = `https://${s.slice(7)}`;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
  if (s.length > MAX_URL_LENGTH || /[\s<>"'`\\]/.test(s)) return null;
  const m = s.match(/^https:\/\/([^/?#:@]+)(:\d{1,5})?([/?#].*)?$/i);
  if (!m) return null;
  const host = m[1].toLowerCase();
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) return null;
  return `https://${host}${m[2] || ''}${m[3] || ''}`;
}

module.exports = { normalizeVirtualTourUrl };
