// Build step for kp-wallpanel.com (no dependencies, Node 18+).
//
//   node tools/build-seo.mjs
//
// index.html is the English page and the single source. Every visible text has
// data-en / data-th, head tags carry data-th-<attr> (e.g. data-th-content).
// This script
//   1. sets "start at ฿N" / "เริ่มต้น(ที่) ฿N" to the cheapest fixed card that is
//      not sold out (reads pub/soldOut, the same data the page uses),
//   2. writes the JSON-LD block (business, website, FAQ) into index.html,
//   3. writes th/index.html: the same page with the Thai text in the HTML, so
//      search engines index Thai, plus Thai JSON-LD,
//   4. writes sitemap.xml with both languages (hreflang).
// Run it after every change to index.html, then commit index.html, th/, sitemap.xml.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITE = 'https://kp-wallpanel.com';
const DB = 'https://kp-wallpanel-default-rtdb.asia-southeast1.firebasedatabase.app';
const SRC = path.join(ROOT, 'index.html');
const OUT_TH = path.join(ROOT, 'th', 'index.html');
const SITEMAP = path.join(ROOT, 'sitemap.xml');

// ───────────────────────── tiny HTML tag scanner ─────────────────────────
// Yields tags with attribute positions. Respects quoted attribute values
// (which may contain "<" and ">"), skips comments and <script>/<style> bodies.
const VOID = new Set(['area','base','br','col','embed','hr','img','input','link','meta','source','track','wbr']);

function* scanTags(html, from = 0) {
  let i = from;
  while (i < html.length) {
    const p = html.indexOf('<', i);
    if (p < 0) return;
    if (html.startsWith('<!--', p)) { const e = html.indexOf('-->', p + 4); i = e < 0 ? html.length : e + 3; continue; }
    if (html[p + 1] === '!' || html[p + 1] === '?') { const e = html.indexOf('>', p); i = e < 0 ? html.length : e + 1; continue; }
    const closing = html[p + 1] === '/';
    let j = p + (closing ? 2 : 1);
    if (!/[A-Za-z]/.test(html[j] || '')) { i = p + 1; continue; }
    let k = j; while (k < html.length && /[A-Za-z0-9-]/.test(html[k])) k++;
    const name = html.slice(j, k).toLowerCase();
    if (closing) {
      const e = html.indexOf('>', k);
      yield { start: p, end: e + 1, name, closing: true, attrs: [] };
      i = e + 1; continue;
    }
    const attrs = []; let selfClosing = false;
    let q = k;
    for (;;) {
      while (/\s/.test(html[q] || '')) q++;
      if (q >= html.length) break;
      if (html[q] === '>') { q++; break; }
      if (html[q] === '/' && html[q + 1] === '>') { selfClosing = true; q += 2; break; }
      if (html[q] === '/') { q++; continue; }
      let a = q; while (q < html.length && !/[\s=>]/.test(html[q]) && !(html[q] === '/' && html[q + 1] === '>')) q++;
      const aname = html.slice(a, q).toLowerCase();
      while (/\s/.test(html[q] || '')) q++;
      let value = null, vStart = -1, vEnd = -1, quote = '';
      if (html[q] === '=') {
        q++; while (/\s/.test(html[q] || '')) q++;
        if (html[q] === '"' || html[q] === "'") {
          quote = html[q]; vStart = q + 1; vEnd = html.indexOf(quote, vStart);
          if (vEnd < 0) throw new Error('unterminated attribute ' + aname + ' at ' + a);
          q = vEnd + 1;
        } else { vStart = q; while (q < html.length && !/[\s>]/.test(html[q])) q++; vEnd = q; }
        value = html.slice(vStart, vEnd);
      }
      attrs.push({ name: aname, value, vStart, vEnd, quote, start: a });
    }
    const tag = { start: p, end: q, name, closing: false, selfClosing: selfClosing || VOID.has(name), attrs };
    yield tag;
    i = q;
    if ((name === 'script' || name === 'style') && !selfClosing) {
      const e = html.toLowerCase().indexOf('</' + name, q);
      i = e < 0 ? html.length : e;
    }
  }
}

function attr(tag, name) { const a = tag.attrs.find(x => x.name === name); return a ? a.value : null; }

function closeOf(html, tag) {
  let depth = 1;
  for (const t of scanTags(html, tag.end)) {
    if (t.name !== tag.name) continue;
    if (t.closing) { if (--depth === 0) return t; }
    else if (!t.selfClosing) depth++;
  }
  throw new Error(`no closing </${tag.name}> for tag at ${tag.start}`);
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENT[e.toLowerCase()] ?? m;
  });
}
const text = s => decode(s).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();

function applyEdits(html, edits) {
  edits.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept = []; let coverEnd = -1;
  for (const e of edits) {
    if (e.start < coverEnd) { if (e.end <= coverEnd) continue; throw new Error('overlapping edits at ' + e.start); }
    kept.push(e); if (e.inner) coverEnd = e.end;
  }
  let out = '', pos = 0;
  for (const e of kept) { out += html.slice(pos, e.start) + e.text; pos = e.end; }
  return out + html.slice(pos);
}

// ───────────────────────── page data ─────────────────────────
function readCards(html) {
  const cards = []; let cur = null;
  for (const t of scanTags(html)) {
    if (t.closing) continue;
    const cls = attr(t, 'class') || '';
    if (/\bprod-card\b/.test(cls)) { cur = { code: '', price: 0 }; cards.push(cur); }
    else if (cur && /\bprod-code\b/.test(cls)) { cur.code = text(html.slice(t.end, closeOf(html, t).start)).toUpperCase(); }
    else if (cur && /\bprod-price\b/.test(cls)) { const m = text(html.slice(t.end, closeOf(html, t).start)).match(/฿\s*(\d+)/); if (m) cur.price = +m[1]; }
  }
  return cards.filter(c => c.code && c.price);
}

// One entry per <details class="faq-item">: its <summary> is the question, its .faq-a the answer.
function readFaq(html) {
  const faq = [];
  for (const t of scanTags(html)) {
    if (t.closing || t.name !== 'details' || !/\bfaq-item\b/.test(attr(t, 'class') || '')) continue;
    const body = html.slice(t.end, closeOf(html, t).start);
    const item = { en: {}, th: {} };
    for (const u of scanTags(body)) {
      if (u.closing || attr(u, 'data-en') == null) continue;
      const key = u.name === 'summary' ? 'q' : /\bfaq-a\b/.test(attr(u, 'class') || '') ? 'a' : null;
      if (!key) continue;
      item.en[key] = text(decode(attr(u, 'data-en')));
      item.th[key] = text(decode(attr(u, 'data-th') || attr(u, 'data-en')));
    }
    if (!item.en.q || !item.en.a || !item.th.q || !item.th.a) throw new Error('FAQ item without question or answer at ' + t.start);
    faq.push(item);
  }
  if (!faq.length) throw new Error('FAQ not found');
  return faq;
}

// data-en must equal what the English page shows, and the numbers in data-th must equal
// the numbers in data-en for prices and sizes. Catches "changed the price in the visible
// text only" before the Thai page goes out with the old price.
function checkTexts(html) {
  const norm = s => decode(decode(s)).replace(/'/g, '"').replace(/\s+/g, ' ').trim();
  const nums = s => (decode(s).match(/\d+(?:\.\d+)?/g) || []).join(',');
  const bad = [];
  for (const t of scanTags(html)) {
    if (t.closing || t.selfClosing) continue;
    const en = attr(t, 'data-en'); if (en == null) continue;
    const content = html.slice(t.end, closeOf(html, t).start);
    if (norm(en) !== norm(content)) bad.push(`data-en differs from the text: "${text(content).slice(0, 60)}"`);
    const th = attr(t, 'data-th'), cls = attr(t, 'class') || '';
    if (th != null && /\bprod-(price|spec)\b/.test(cls) && nums(th) !== nums(en)) bad.push(`Thai numbers differ: "${text(en)}" vs "${text(th)}"`);
  }
  if (bad.length) throw new Error('text check failed - update data-en/data-th too:\n  ' + bad.join('\n  '));
}

async function soldOutCodes() {
  try {
    const r = await fetch(DB + '/pub/soldOut.json', { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = (await r.json()) || {};
    return new Set(Object.keys(j).filter(k => j[k]).map(k => k.trim().toUpperCase()));
  } catch (e) {
    console.warn('! could not read pub/soldOut (' + e.message + ') - prices in the text stay as they are');
    return null;
  }
}

// ───────────────────────── JSON-LD ─────────────────────────
function jsonLd(lang, faq, minPrice, maxPrice, title) {
  const th = lang === 'th';
  const pageUrl = th ? SITE + '/th/' : SITE + '/';
  const business = {
    '@type': ['Store', 'HomeAndConstructionBusiness'],
    '@id': SITE + '/#business',
    name: 'KP Wallpanel',
    alternateName: 'KP Wallpanel ไม้เทียมเกรดพรีเมี่ยม จำหน่ายทั้งปลีกและส่ง',
    description: th
      ? 'KP Wallpanel จำหน่ายแผ่นวอลล์พาเนลและแผ่นฝ้า WPC (ไม้เทียม) และ PVC ยาว 290 ซม. กันน้ำ กันปลวก ทั้งปลีกและส่ง ส่งฟรีทั่วประเทศไทยเมื่อสั่ง 25 แผ่นขึ้นไป ตั้งอยู่ที่คลองหลวง ปทุมธานี'
      : 'KP Wallpanel sells WPC (wood plastic composite) and PVC wall and ceiling panels in Thailand: 290 cm long, waterproof and termite-proof, retail and wholesale, with free nationwide delivery on orders of 25 panels or more. Based in Khlong Luang, Pathum Thani.',
    url: SITE + '/',
    logo: SITE + '/logo-512.png',
    image: SITE + '/og-image.jpg',
    telephone: '+66637498655',
    email: 'info@kp-wallpanel.com',
    priceRange: `฿${minPrice}–฿${maxPrice}`,
    currenciesAccepted: 'THB',
    address: {
      '@type': 'PostalAddress',
      streetAddress: th ? '3/19 ซอยบงกช 67 ต.คลองสอง' : '3/19 Soi Bong Koch 67, Khlong Song',
      addressLocality: th ? 'อ.คลองหลวง' : 'Khlong Luang',
      addressRegion: th ? 'ปทุมธานี' : 'Pathum Thani',
      postalCode: '12120',
      addressCountry: 'TH'
    },
    geo: { '@type': 'GeoCoordinates', latitude: 14.022809, longitude: 100.647602 },
    hasMap: 'https://maps.google.com/?cid=12891022013473746278',
    openingHoursSpecification: [{
      '@type': 'OpeningHoursSpecification',
      dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'],
      opens: '08:30', closes: '18:00'
    }],
    areaServed: { '@type': 'Country', name: 'Thailand' },
    knowsLanguage: ['th', 'en'],
    sameAs: [
      'https://www.facebook.com/kp.wallpanel',
      'https://www.tiktok.com/@kp.wallpanel',
      'https://www.youtube.com/@kp.wallpanel',
      'https://line.me/R/ti/p/@kp.wallpanel',
      'https://maps.google.com/?cid=12891022013473746278'
    ]
  };
  const website = {
    '@type': 'WebSite', '@id': SITE + '/#website', url: SITE + '/', name: 'KP Wallpanel',
    inLanguage: ['en', 'th'], publisher: { '@id': SITE + '/#business' }
  };
  const page = {
    '@type': 'FAQPage', '@id': pageUrl + '#webpage', url: pageUrl, name: title, inLanguage: lang,
    isPartOf: { '@id': SITE + '/#website' }, about: { '@id': SITE + '/#business' },
    primaryImageOfPage: { '@type': 'ImageObject', url: SITE + '/og-image.jpg', width: 1200, height: 630 },
    mainEntity: faq.map(f => ({ '@type': 'Question', name: f[lang].q, acceptedAnswer: { '@type': 'Answer', text: f[lang].a } }))
  };
  return { '@context': 'https://schema.org', '@graph': [business, website, page] };
}

function putJsonLd(html, obj) {
  const re = /(<!-- seo:jsonld[^>]*-->)[\s\S]*?(\s*<!-- \/seo:jsonld -->)/;
  if (!re.test(html)) throw new Error('seo:jsonld markers missing');
  const json = JSON.stringify(obj, null, 2).replace(/<\//g, '<\\/').replace(/\n/g, '\n  ');
  return html.replace(re, (m, a, b) => `${a}\n  <script type="application/ld+json">\n  ${json}\n  </script>${b}`);
}

// ───────────────────────── Thai page ─────────────────────────
function toThai(html) {
  const edits = []; let n = 0;
  for (const t of scanTags(html)) {
    if (t.closing) continue;
    // data-th-<attr>: swap that attribute's value
    for (const a of t.attrs) {
      const m = a.name.match(/^data-th-(.+)$/);
      if (!m || a.value == null) continue;
      const target = t.attrs.find(x => x.name === m[1]);
      if (target && target.vStart >= 0) edits.push({ start: target.vStart, end: target.vEnd, text: a.value });
      else edits.push({ start: t.end - (t.selfClosing && html[t.end - 2] === '/' ? 2 : 1), end: t.end - (t.selfClosing && html[t.end - 2] === '/' ? 2 : 1), text: ` ${m[1]}="${a.value}"` });
    }
    // data-th: replace the element's content (same as the in-page language switch)
    const th = attr(t, 'data-th');
    if (th != null && !t.selfClosing) {
      const close = closeOf(html, t);
      edits.push({ start: t.end, end: close.start, text: t.name === 'title' ? th : decode(th), inner: true });
      n++;
    }
  }
  let out = applyEdits(html, edits);
  const swap = (a, b) => { if (!out.includes(a)) throw new Error('not found: ' + a); out = out.replace(a, b); };
  swap('<html lang="en">', '<html lang="th">');
  swap('class="lang-btn active" id="btn-en" href="/" hreflang="en" lang="en" aria-current="page"', 'class="lang-btn" id="btn-en" href="/" hreflang="en" lang="en"');
  swap('class="lang-btn" id="btn-th" href="/th/" hreflang="th" lang="th"', 'class="lang-btn active" id="btn-th" href="/th/" hreflang="th" lang="th" aria-current="page"');
  out = out.replace(/^<!DOCTYPE html>\r?\n/i, m => m + '<!-- GENERATED from /index.html by tools/build-seo.mjs - do not edit this file -->\n');
  return { html: out, replaced: n };
}

// ───────────────────────── sitemap ─────────────────────────
function sitemap(lastmod) {
  const alt = ['en', SITE + '/'], altTh = ['th', SITE + '/th/'], def = ['x-default', SITE + '/'];
  const links = [alt, altTh, def].map(([l, h]) => `    <xhtml:link rel="alternate" hreflang="${l}" href="${h}"/>`).join('\n');
  const url = loc => `  <url>\n    <loc>${loc}</loc>\n    <lastmod>${lastmod}</lastmod>\n${links}\n  </url>`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${url(SITE + '/')}\n${url(SITE + '/th/')}\n</urlset>\n`;
}

// ───────────────────────── main ─────────────────────────
// git on Windows may check files out with CRLF; work in LF so output is stable
const read = f => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n') : null);
const srcBefore = read(SRC);
let src = srcBefore;

checkTexts(src);
const cards = readCards(src);
if (cards.length < 5) throw new Error('found only ' + cards.length + ' product cards');
const PRICE_FROM = /(เริ่มต้น(?:ที่)? ฿|start at ฿)(\d+)/g;
const sold = await soldOutCodes();
let minPrice;
if (sold) {
  const inStock = cards.filter(c => !sold.has(c.code));
  minPrice = Math.min(...(inStock.length ? inStock : cards).map(c => c.price));
  src = src.replace(PRICE_FROM, (m, a) => a + minPrice);
  console.log(`in stock: ${inStock.length} of ${cards.length} fixed cards`);
} else {
  // offline: keep the price that is already in the text, so text and JSON-LD agree
  const m = [...src.matchAll(PRICE_FROM)].map(x => +x[2]);
  if (!m.length) throw new Error('no "start at ฿N" in the page and pub/soldOut unreachable');
  minPrice = Math.min(...m);
}
const maxPrice = Math.max(...cards.map(c => c.price));

const faq = readFaq(src);
const titleEn = text(src.match(/<title[^>]*>([\s\S]*?)<\/title>/)[1]);
const titleTh = text(src.match(/<title[^>]*data-th="([^"]*)"/)[1]);
src = putJsonLd(src, jsonLd('en', faq, minPrice, maxPrice, titleEn));

let { html: th, replaced } = toThai(src);
th = putJsonLd(th, jsonLd('th', faq, minPrice, maxPrice, titleTh));

// sanity checks
const rel = [...src.matchAll(/\s(?:src|href)="(?![a-z][a-z0-9+.-]*:|\/|#|')([^"]*)"/gi)].map(m => m[1]);
if (rel.length) throw new Error('relative URLs break /th/: ' + rel.join(', '));
if (replaced < 100) throw new Error('only ' + replaced + ' Thai texts replaced');
for (const h of [src, th]) for (const m of h.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) JSON.parse(m[1]);

const thBefore = read(OUT_TH);
const changed = src !== srcBefore || th !== thBefore;
if (src !== srcBefore) fs.writeFileSync(SRC, src, 'utf8');
if (th !== thBefore) { fs.mkdirSync(path.dirname(OUT_TH), { recursive: true }); fs.writeFileSync(OUT_TH, th, 'utf8'); }
const smBefore = read(SITEMAP);
if (changed || !smBefore || !smBefore.includes('/th/')) {
  fs.writeFileSync(SITEMAP, sitemap(new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Bangkok' })), 'utf8');
}

console.log(`price from ฿${minPrice} (max ฿${maxPrice}), FAQ ${faq.length}, Thai texts ${replaced}`);
console.log(changed ? 'updated: index.html / th/index.html / sitemap.xml' : 'nothing changed');
