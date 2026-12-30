const crypto = require('crypto');

const API_VERSION = 1;
const MAX_NAME_GRAPHEMES = 32;
const MAX_TAGLINE_GRAPHEMES = 96;

/**
 * Truncate text safely by Unicode grapheme clusters so non-English scripts
 * (Hindi, Gujarati, Tamil, Telugu, etc.) never split mid-character.
 */
function truncateGraphemes(input, maxLen) {
  const str = String(input || '').trim();
  if (!str) return '';
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
    const segments = [];
    for (const seg of segmenter.segment(str)) {
      segments.push(seg.segment);
      if (segments.length >= maxLen) break;
    }
    return segments.join('');
  }
  return Array.from(str).slice(0, maxLen).join('');
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getBrand() {
  const serverName = truncateGraphemes(process.env.SERVER_NAME || 'HOLY CLASH', MAX_NAME_GRAPHEMES) || 'HOLY CLASH';
  const shortName = truncateGraphemes(process.env.SERVER_SHORT_NAME || serverName, MAX_NAME_GRAPHEMES) || serverName;
  const tagline = truncateGraphemes(process.env.SERVER_TAGLINE || 'Guild dashboard and control room', MAX_TAGLINE_GRAPHEMES) || 'Guild dashboard and control room';
  const minAppVersion = String(process.env.MIN_APP_VERSION || '1.0.0').trim();

  const revInput = `${serverName}|${shortName}|${tagline}`;
  const brandRevision = process.env.BRAND_REVISION
    ? String(process.env.BRAND_REVISION).trim()
    : crypto.createHash('sha256').update(revInput).digest('hex').slice(0, 12);

  return {
    app: 'holy-clash-dashboard',
    apiVersion: API_VERSION,
    serverName,
    shortName,
    tagline,
    minAppVersion,
    brandRevision,
    logoPath: '/icons/icon-512x512.png',
    icon192Path: '/icons/icon-192x192.png',
  };
}

function resolveServerName(text, brand = getBrand()) {
  if (text === null || text === undefined) return '';
  return String(text)
    .replace(/\{SERVER_NAME\}/g, brand.serverName)
    .replace(/\{SHORT_NAME\}/g, brand.shortName)
    .replace(/\{TAGLINE\}/g, brand.tagline);
}

function getAppConfig() {
  const brand = getBrand();
  return {
    app: brand.app,
    apiVersion: brand.apiVersion,
    serverName: brand.serverName,
    shortName: brand.shortName,
    tagline: brand.tagline,
    minAppVersion: brand.minAppVersion,
    brandRevision: brand.brandRevision,
  };
}

module.exports = {
  API_VERSION,
  MAX_NAME_GRAPHEMES,
  truncateGraphemes,
  escapeHtml,
  getBrand,
  resolveServerName,
  getAppConfig,
};
