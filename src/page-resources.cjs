'use strict';

const SLOT_ATTRIBUTES = ['data-ad-client', 'data-ad-slot', 'data-ad-unit', 'data-google-query-id'];
const RESOURCE_EVIDENCE_ATTRIBUTES = Object.freeze(['id', 'class', 'src', 'title', 'aria-label', ...SLOT_ATTRIBUTES]);
const AD_HOSTS = ['doubleclick.net', 'googlesyndication.com', 'googleadservices.com'];
const LABEL_ROLES = new Set(['article', 'complementary', 'dialog', 'figure', 'generic', 'group', 'iframe', 'image',
  'img', 'main', 'region', 'rootwebarea', 'section', 'webarea']);
const AD_LABEL = /^(?:ads?|advertisements?|paid (?:ad|promotion)|promoted|sponsored(?: content| post)?|广告(?:推广|位)?|廣告(?:推廣|位)?|[赞贊]助(?:[内內]容)?|付[费費]推[广廣])\s*[:.：]?$/i;
const STRUCTURE_TOKEN = /^(?:adsbygoogle|advertisement|ad[-_](?:box|slot|unit|container|banner|wrapper|frame)|sponsored[-_](?:content|post|item)|div[-_]gpt[-_]ad(?:[-_]\S+)?|google_ads_iframe_\S+)$/i;

function shortText(value, max = 160) {
  return typeof value === 'string' && value.length <= max ? value.trim() : '';
}

function matchesAdHost(value) {
  const source = shortText(value, 1200);
  if (!/^https?:\/\//i.test(source) && !source.startsWith('//')) return false;
  try {
    const host = new URL(source.startsWith('//') ? `https:${source}` : source).hostname.replace(/\.$/, '');
    return AD_HOSTS.some(adHost => host === adHost || host.endsWith(`.${adHost}`));
  } catch {
    return false;
  }
}

function classifyPageResource({ tag, role, name, attributes, url, adFrameStatus } = {}) {
  const nodeTag = shortText(tag, 24).toLowerCase();
  if (['script', 'style', 'meta', 'link'].includes(nodeTag)) return null;
  const normalizedRole = shortText(role, 40).toLowerCase();
  const attrs = attributes || {};
  const evidence = [];
  const frameType = adFrameStatus?.adFrameType;
  if (frameType === 'root') evidence.push('chromium_ad_frame');
  if (frameType === 'child') evidence.push('chromium_ad_subframe');

  const provider = matchesAdHost(url) || matchesAdHost(attrs.src);
  const slot = SLOT_ATTRIBUTES.some(attribute => shortText(attrs[attribute]));
  const structure = [attrs.id, attrs.class].some(value => shortText(value, 512).split(/\s+/).some(token => STRUCTURE_TOKEN.test(token)));
  const label = (!normalizedRole || LABEL_ROLES.has(normalizedRole)) &&
    !['a', 'button', 'input', 'select', 'textarea'].includes(nodeTag) &&
    [name, attrs['aria-label'], attrs.title].some(value => AD_LABEL.test(shortText(value)));
  if (provider) evidence.push('ad_origin');
  if (slot) evidence.push('ad_slot_attribute');
  if (structure) evidence.push('ad_structure_token');
  if (label) evidence.push('ad_disclosure');
  if (evidence.length === 0) return null;

  const high = frameType === 'root' || provider || slot || (structure && label);
  const medium = frameType === 'child' || label;
  return { kind: 'ad-like', confidence: high ? 'high' : medium ? 'medium' : 'low', evidence };
}

module.exports = { classifyPageResource, RESOURCE_EVIDENCE_ATTRIBUTES };
