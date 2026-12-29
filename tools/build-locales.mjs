#!/usr/bin/env node
// Builds the Spanish and Portuguese home pages from the English one.
//
//   node tools/build-locales.mjs              build es/index.html, pt/index.html and i18n/*.js
//   node tools/build-locales.mjs --check      fail if those files are out of date (nothing is written)
//   node tools/build-locales.mjs --missing es list what still needs translating, as JSON to paste
//
// How it works
//   index.html is the only page you edit. locales/<lang>.json holds the
//   translation of every piece of text on it, plus every message app.js shows
//   (the t('key', 'English') calls). The build swaps each English text for its
//   translation and writes <lang>/index.html and i18n/<lang>.js.
//
//   It stops with an error, and writes nothing, when:
//     - a text on index.html has no translation (new or reworded English text),
//     - a translation no longer matches anything on the page (stale entry),
//     - a message in app.js is new, or its English changed since it was translated.
//   So after editing index.html or app.js, run this script and translate what it
//   lists. Texts that are the same in every language (brand names, "EN") go in
//   the locale's "keep" list.
//
// No dependencies: plain Node 18+.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SITE = 'https://followeranalyzer.io';
const LANGS = ['es', 'pt'];
const read = p => readFileSync(join(ROOT, p), 'utf8');

// Attributes whose values people see or hear (screen readers, search results).
const TEXT_ATTRS = ['aria-label', 'placeholder', 'title', 'alt'];
// <meta> tags whose content is visible in search results and link previews.
const TEXT_METAS = ['description', 'og:title', 'og:description', 'og:image:alt', 'twitter:title', 'twitter:description'];
// JSON-LD values that are identifiers, not text.
const JSONLD_SKIP_KEYS = new Set(['@context', '@type', 'url', 'price', 'priceCurrency', 'applicationCategory', 'image', 'mainEntityOfPage']);

const norm = s => s.replace(/\s+/g, ' ').trim();
const hasWords = s => /\p{L}{2,}/u.test(s);

// ── Tokenizing ──────────────────────────────────────────────────────────────
// Splits HTML into tags and text. Text inside <script>, <style> and comments
// is never translated (JSON-LD is handled separately, as data).
function tokenize(html) {
  const out = [];
  const re = /<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1>|<[^>]+>|[^<]+/gi;
  let m;
  while ((m = re.exec(html))) {
    const t = m[0];
    if (t.startsWith('<!--')) out.push({ kind: 'comment', raw: t });
    else if (/^<(script|style)\b/i.test(t)) out.push({ kind: 'block', raw: t });
    else if (t.startsWith('<')) out.push({ kind: 'tag', raw: t });
    else out.push({ kind: 'text', raw: t });
  }
  return out;
}

// Calls fn(value, name) for every translatable attribute in a tag and returns
// the tag with the values it gave back.
function mapTagText(tag, fn) {
  const isMeta = /^<meta\b/i.test(tag);
  if (isMeta) {
    const key = (tag.match(/\b(?:name|property)="([^"]*)"/i) || [])[1];
    if (!TEXT_METAS.includes(key)) return tag;
    return tag.replace(/(\scontent=")([^"]*)(")/i, (all, a, v, b) => a + fn(v, 'meta ' + key) + b);
  }
  return tag.replace(new RegExp('(\\s(?:' + TEXT_ATTRS.join('|') + ')=")([^"]*)(")', 'gi'),
    (all, a, v, b) => a + fn(v, a.trim().replace(/="$/, '')) + b);
}

// Calls fn(string) for every translatable string in a JSON-LD value.
function mapJsonText(value, fn, key) {
  if (typeof value === 'string') return JSONLD_SKIP_KEYS.has(key) ? value : fn(value);
  if (Array.isArray(value)) return value.map(v => mapJsonText(v, fn, key));
  if (value && typeof value === 'object') {
    const o = {};
    for (const [k, v] of Object.entries(value)) o[k] = mapJsonText(v, fn, k);
    return o;
  }
  return value;
}

// ── Messages in app.js ─────────────────────────────────────────────────────
function appMessages() {
  const src = read('app.js');
  const found = new Map();
  const re = /\bt\('([a-z0-9_]+)',\s*'((?:[^'\\]|\\.)*)'/g;
  let m;
  while ((m = re.exec(src))) {
    const english = m[2].replace(/\\'/g, "'");
    if (found.has(m[1]) && found.get(m[1]) !== english) throw new Error(`app.js uses the key "${m[1]}" with two different English texts.`);
    found.set(m[1], english);
  }
  return found;
}

// Every text, attribute value and JSON-LD string on the English page. Only
// these are looked up for translation, so text that a locale's "raw"
// replacements insert (already in that language) is left alone.
function englishTexts() {
  const sets = { text: new Set(), attrs: new Set(), jsonld: new Set() };
  for (const tok of tokenize(read('index.html'))) {
    if (tok.kind === 'text') sets.text.add(norm(tok.raw));
    else if (tok.kind === 'tag') mapTagText(tok.raw, v => { sets.attrs.add(norm(v)); return v; });
    else if (tok.kind === 'block' && /type="application\/ld\+json"/.test(tok.raw)) {
      const open = tok.raw.match(/^<script[^>]*>/)[0];
      mapJsonText(JSON.parse(tok.raw.slice(open.length, -'</script>'.length)), v => { sets.jsonld.add(norm(v)); return v; });
    }
  }
  return sets;
}

// ── Building one language ──────────────────────────────────────────────────
function build(lang) {
  const english = englishTexts();
  const loc = JSON.parse(read(`locales/${lang}.json`));
  const keep = new Set(loc.keep || []);
  const problems = [];
  const used = { text: new Set(), attrs: new Set(), jsonld: new Set() };
  const missing = { text: {}, attrs: {}, jsonld: {}, js: {} };

  const englishSet = english;
  const translate = (kind, english) => {
    const key = norm(english);
    if (!hasWords(key) || keep.has(key) || !englishSet[kind].has(key)) return null;
    if (Object.prototype.hasOwnProperty.call(loc[kind] || {}, key)) { used[kind].add(key); return loc[kind][key]; }
    missing[kind][key] = '';
    return null;
  };

  // Omit links to guides that have no localized equivalent yet.
  let html = read('index.html').replace(/^ *<!-- English only -->[\s\S]*?<!-- End English only -->\n/gm, '');

  // 1. Exact replacements that are not about text: links, the current language…
  for (const [from, to] of loc.raw || []) {
    if (!html.includes(from)) problems.push(`raw replacement no longer matches index.html: ${from.slice(0, 80)}`);
    html = html.split(from).join(to);
  }

  // 2. Text, attributes and JSON-LD.
  const tokens = tokenize(html).map(tok => {
    if (tok.kind === 'text') {
      const tr = translate('text', tok.raw);
      if (tr == null) return tok.raw;
      const lead = tok.raw.match(/^\s*/)[0], trail = tok.raw.match(/\s*$/)[0];
      return lead + tr + trail;
    }
    if (tok.kind === 'tag') return mapTagText(tok.raw, v => translate('attrs', v) ?? v);
    if (tok.kind === 'block' && /type="application\/ld\+json"/.test(tok.raw)) {
      const open = tok.raw.match(/^<script[^>]*>/)[0];
      const data = JSON.parse(tok.raw.slice(open.length, -'</script>'.length));
      const out = mapJsonText(data, v => translate('jsonld', v) ?? v);
      if (out['@type'] === 'WebApplication') { out.url = SITE + loc.path; out.inLanguage = loc.htmlLang; }
      return open + '\n' + JSON.stringify(out, null, 2) + '\n</script>';
    }
    return tok.raw;
  });
  html = tokens.join('');

  // 3. Page-level settings.
  const page = [
    ['<html lang="en">', `<html lang="${loc.htmlLang}">`],
    ['<link rel="canonical" href="https://followeranalyzer.io/" />', `<link rel="canonical" href="${SITE}${loc.path}" />`],
    ['<meta property="og:url" content="https://followeranalyzer.io/" />', `<meta property="og:url" content="${SITE}${loc.path}" />`],
    ['<meta property="og:locale" content="en_US" />', `<meta property="og:locale" content="${loc.ogLocale}" />`],
    ['<script defer src="/app.js"></script>', `<script defer src="/i18n/${lang}.js"></script>\n<script defer src="/app.js"></script>`]
  ];
  for (const [from, to] of page) {
    if (!html.includes(from)) problems.push(`index.html no longer contains: ${from}`);
    html = html.replace(from, to);
  }
  html = html.replace('<!DOCTYPE html>', `<!DOCTYPE html>\n<!-- Generated by tools/build-locales.mjs from index.html and locales/${lang}.json.\n     Do not edit this file: edit those, then run  node tools/build-locales.mjs -->`);

  // 4. Stale entries.
  for (const kind of ['text', 'attrs', 'jsonld']) {
    for (const key of Object.keys(loc[kind] || {})) if (!used[kind].has(key)) problems.push(`${kind}: translation no longer used (English changed or removed): "${key.slice(0, 90)}"`);
  }

  // 5. app.js messages.
  const messages = appMessages();
  const strings = {};
  for (const [key, english] of messages) {
    const entry = (loc.js || {})[key];
    if (!entry) { missing.js[key] = { en: english, [lang]: '' }; continue; }
    if (entry.en !== english) problems.push(`js "${key}": English changed. Was "${entry.en}", now "${english}". Update the translation and its "en".`);
    for (const ph of english.match(/\{\w+\}/g) || []) if (!entry[lang].includes(ph)) problems.push(`js "${key}": translation is missing ${ph}`);
    strings[key] = entry[lang];
  }
  for (const key of Object.keys(loc.js || {})) if (!messages.has(key)) problems.push(`js "${key}": no longer used in app.js`);

  const js = `// Generated by tools/build-locales.mjs from locales/${lang}.json. Do not edit.\nwindow.FA_STRINGS = ${JSON.stringify({ lang, strings }, null, 2)};\n`;
  return { html, js, problems, missing };
}

// ── Main ───────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
if (args[0] === '--missing') {
  const lang = args[1];
  if (!LANGS.includes(lang)) { console.error('Usage: --missing <' + LANGS.join('|') + '>'); process.exit(2); }
  const { missing } = build(lang);
  console.log(JSON.stringify(missing, null, 2));
  process.exit(0);
}

const check = args.includes('--check');
let failed = false;
const outputs = [];
for (const lang of LANGS) {
  const { html, js, problems, missing } = build(lang);
  const counts = Object.entries(missing).map(([k, v]) => [k, Object.keys(v).length]).filter(([, n]) => n);
  for (const [kind, n] of counts) problems.push(`${n} ${kind} item(s) have no translation. See: node tools/build-locales.mjs --missing ${lang}`);
  if (problems.length) {
    failed = true;
    console.error(`\n${lang}: ${problems.length} problem(s)`);
    for (const p of problems) console.error('  - ' + p);
  }
  outputs.push([`${lang}/index.html`, html], [`i18n/${lang}.js`, js]);
}
if (failed) { console.error('\nNothing was written.'); process.exit(1); }

let stale = 0;
for (const [path, content] of outputs) {
  const full = join(ROOT, path);
  const current = existsSync(full) ? readFileSync(full, 'utf8') : null;
  if (current === content) continue;
  stale++;
  if (check) { console.error(`out of date: ${path}`); continue; }
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  console.log(`wrote ${path}`);
}
if (check && stale) { console.error('\nRun: node tools/build-locales.mjs'); process.exit(1); }
console.log(check ? 'All language pages are up to date.' : stale ? 'Done.' : 'Already up to date.');
