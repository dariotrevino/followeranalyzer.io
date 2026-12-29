// ── Language ───────────────────────────────────────────────────────────────
//
// The page's language comes from <html lang>. Every message this script shows
// goes through t(key, English, values): the English text written here is the
// default, and /es/ and /pt/ load /i18n/<lang>.js first, which supplies the
// translations. Those files are generated from locales/<lang>.json by
// tools/build-locales.mjs, which also refuses to build if a message here has
// no translation or its English changed since it was translated.
const LANG = (document.documentElement.lang || 'en').slice(0, 2).toLowerCase();
const LOCALE = { en: 'en-US', es: 'es', pt: 'pt-BR' }[LANG] || 'en-US';
const STRINGS = (window.FA_STRINGS && window.FA_STRINGS.lang === LANG) ? window.FA_STRINGS.strings : {};

function t(key, english, values) {
  let text = Object.prototype.hasOwnProperty.call(STRINGS, key) ? STRINGS[key] : english;
  if (values) text = text.replace(/\{(\w+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(values, k) ? values[k] : m));
  return text;
}

// Numbers and dates in the page's language (1,234 in English, 1.234 in Spanish).
const num = n => Number(n).toLocaleString(LOCALE);

let followersData = null;
let followingData = null;
let ghostList = [];
let reverseList = [];
let mutualList = [];

// Saving is opt-in. Nothing is written to localStorage unless the visitor
// ticks "Remember this analysis", and unticking deletes the saved copy.
const STORAGE_KEY = 'fa_last_analysis_v1';
const REMEMBER_KEY = 'fa_remember_v1';
const STORAGE_MAX_BYTES = 2.5 * 1024 * 1024;

// Follower / following totals for the analysis on screen. Kept separately
// because a large saved analysis does not include the two full lists.
let totals = { following: null, followers: null };

const uploadFile = document.getElementById('uploadFile');
const uploadZone = document.getElementById('uploadZone');
const followersStatus = document.getElementById('followersStatus');
const followingStatus = document.getElementById('followingStatus');
const uploadStatus = document.getElementById('uploadStatus');
const uploadNote = document.getElementById('uploadNote');
const resetBtn = document.getElementById('resetBtn');
const resetRow = document.getElementById('resetRow');
const analyzeBtn = document.getElementById('analyzeBtn');
const rememberToggle = document.getElementById('rememberToggle');
const rememberHint = document.getElementById('rememberHint');
const REMEMBER_HINT_OFF = rememberHint.textContent;
const REMEMBER_HINT_ON = t('remember_on', 'Saved in this browser only. Untick to delete the saved copy.');
const REMEMBER_HINT_FAILED = t('remember_failed', 'This browser would not save it (storage is full or blocked).');


// ── Untrusted input ────────────────────────────────────────────────────────
//
// Everything in an export file (and anything read back from localStorage) is
// treated as untrusted. Usernames must look like real Instagram usernames
// before they are kept, and all text is escaped before it goes into the page.

// Instagram usernames: letters, digits, periods and underscores, up to 30 chars.
const USERNAME_RE = /^[a-z0-9._]{1,30}$/;

// instagram.com path segments that are pages, not profiles.
const NOT_PROFILES = new Set(['_u', 'p', 'reel', 'reels', 'explore', 'accounts', 'stories', 'direct', 'tv']);

// Returns a clean lowercase username, or null if the value is not one.
function cleanUsername(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.trim().toLowerCase();
  return USERNAME_RE.test(name) && !NOT_PROFILES.has(name) ? name : null;
}

// Pulls the username out of a profile link (handles the /_u/ form too).
function usernameFromHref(href) {
  if (typeof href !== 'string') return null;
  const m = href.match(/instagram\.com\/_u\/([^/?#\s]+)/) || href.match(/instagram\.com\/([^/?#\s]+)/);
  return m ? cleanUsername(m[1]) : null;
}

// HTML exports write dates as text in the account's language ("Jan 05, 2024
// 3:45 pm", "ene 05, 2024 3:45 pm", "5 de fev. de 2024 15:45"). Browsers only
// understand the English ones, so Spanish and Portuguese months are read here.
// Returns milliseconds, or 0 if the text is not a date we recognise.
const MONTHS = {
  jan: 0, ene: 0, feb: 1, fev: 1, mar: 2, apr: 3, abr: 3, may: 4, mai: 4, jun: 5,
  jul: 6, aug: 7, ago: 7, sep: 8, set: 8, oct: 9, out: 9, nov: 10, dec: 11, dic: 11, dez: 11
};
function parseExportDate(text) {
  const s = text.toLowerCase();
  const word = (s.match(/\p{L}{3,}/gu) || []).find(w => w.slice(0, 3) in MONTHS);
  const year = s.match(/\b(20\d\d)\b/);
  const day = s.match(/\b(\d{1,2})\b(?!:)/);
  if (!word || !year || !day) return Date.parse(text) || 0;
  const clock = s.match(/\b(\d{1,2}):(\d\d)(?::(\d\d))?\s*([ap])?/);
  let hour = clock ? Number(clock[1]) : 0;
  if (clock && clock[4]) hour = (hour % 12) + (clock[4] === 'p' ? 12 : 0);
  return new Date(Number(year[1]), MONTHS[word.slice(0, 3)], Number(day[1]), hour, clock ? Number(clock[2]) : 0, clock && clock[3] ? Number(clock[3]) : 0).getTime() || 0;
}

// The only shape a user record is allowed to have. The profile link is always
// rebuilt from the validated username, never copied from the file.
// ts is the follow time in milliseconds (0 if unknown), used for sorting.
function makeUser(username, date, ts) {
  const cleanDate = typeof date === 'string' ? date.trim().slice(0, 40) : '';
  let time = Number(ts);
  if (!Number.isFinite(time) || time <= 0) time = parseExportDate(cleanDate);
  return {
    username,
    href: 'https://www.instagram.com/' + username,
    date: cleanDate,
    ts: time > 0 ? time : 0
  };
}

// Re-validates a list that came from somewhere we do not control.
function sanitizeUsers(list) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(list)) return out;
  for (const u of list) {
    const name = cleanUsername(u && u.username);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(makeUser(name, u.date, u.ts));
  }
  return out;
}

// ── Usage counts ───────────────────────────────────────────────────────────
//
// Tells Google Analytics which steps and buttons are used, so we can see how
// many visitors finish an analysis, get stuck on a file or click Buy me a
// coffee. Only the event name and a fixed label from this file are sent. Never usernames, list
// sizes, file names or anything else read from an export.
function track(name, params) {
  try {
    if (typeof window.gtag === 'function') window.gtag('event', name, params || {});
  } catch {}
}

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}


// ── Parsers ────────────────────────────────────────────────────────────────

// HTML export: followers use /instagram.com/username, following uses /instagram.com/_u/username
function parseHTML(htmlText) {
  const doc = new DOMParser().parseFromString(htmlText, 'text/html');
  const users = [];
  const seen = new Set();

  doc.querySelectorAll('a[href*="instagram.com/"]').forEach(link => {
    const username = usernameFromHref(link.getAttribute('href'));
    if (!username || seen.has(username)) return;
    seen.add(username);

    // Date is in the next sibling div
    let dateText = '';
    const parent = link.closest('div');
    if (parent) {
      const sib = parent.nextElementSibling;
      if (sib && sib.tagName === 'DIV') dateText = sib.textContent;
    }

    users.push(makeUser(username, dateText));
  });

  return users;
}

// The date format is built once and reused. Building it is slow, and doing it
// for every account froze the page for seconds on large exports.
const dayFormat = new Intl.DateTimeFormat(LOCALE, { year: 'numeric', month: 'short', day: 'numeric' });

// JSON export:
//   followers_1.json  →  array of { title, string_list_data: [{value, href, timestamp}] }
//   following.json    →  { relationships_following: [ { title, string_list_data: [{href, timestamp}] } ] }
//
// Key difference: following entries have the username in `title` and in the `href`,
// but NOT in string_list_data[].value (that field is absent). Followers have it in value.
function parseJSON(jsonText) {
  const users = [];
  const seen = new Set();

  let data;
  try { data = JSON.parse(jsonText); } catch { return users; }

  const processItem = item => {
    const list = item?.string_list_data;
    const entry = Array.isArray(list) ? list[0] : null;

    // First field that holds a valid username wins: title (following),
    // then value (followers), then the profile link as a last resort.
    const username = cleanUsername(item?.title) || cleanUsername(entry?.value) || usernameFromHref(entry?.href);

    if (!username || seen.has(username)) return;
    seen.add(username);

    let dateText = '';
    let ts = 0;
    const stamp = Number(entry?.timestamp);
    if (Number.isFinite(stamp) && stamp > 0) {
      const d = new Date(stamp * 1000);
      if (!isNaN(d)) {
        dateText = dayFormat.format(d);
        ts = stamp * 1000;
      }
    }
    users.push(makeUser(username, dateText, ts));
  };

  // Followers: top-level array
  if (Array.isArray(data)) data.forEach(processItem);

  // Following: object with relationships_following key
  if (Array.isArray(data?.relationships_following)) data.relationships_following.forEach(processItem);

  return users;
}

function parseFile(text, filename) {
  const isJSON = filename.toLowerCase().endsWith('.json');
  return isJSON ? parseJSON(text) : parseHTML(text);
}


// ── File helpers ───────────────────────────────────────────────────────────

function readFile(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = e => res(e.target.result);
    r.onerror = () => rej(new Error('read error'));
    r.readAsText(file);
  });
}

function readFileAsArrayBuffer(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = e => res(e.target.result);
    r.onerror = () => rej(new Error('read error'));
    r.readAsArrayBuffer(file);
  });
}

function basename(path) {
  const parts = path.replace(/\\/g, '/').split('/');
  return parts[parts.length - 1] || path;
}

// Decides what an export file is from its name alone:
//   followers_1.json, followers_2.html, "followers (1).json"  → 'followers'
//   following.json, "following copy.html"                      → 'following'
// Every other file in the export (blocked_profiles, pending_follow_requests,
// following_hashtags, ...) returns null and is ignored. Files are never
// guessed from their content: that is how unrelated lists used to get
// counted as followers.
function classifyPath(path) {
  const name = basename(path).toLowerCase();
  const m = name.match(/^(followers|following)(?:[^a-z]|copy)*\.(json|html?)$/);
  return m ? m[1] : null;
}

function mergeUsers(existing, incoming) {
  const seen = new Set((existing || []).map(u => u.username));
  const out = existing ? existing.slice() : [];
  for (const u of incoming) {
    if (!seen.has(u.username)) { seen.add(u.username); out.push(u); }
  }
  return out;
}

// True once the loaded files have been analyzed (or an analysis was restored).
// The next drop after that starts a new analysis instead of adding to this one.
let analyzed = false;

// Rewrites the three status lines and the buttons from the current state.
function updateZoneUI() {
  followersStatus.textContent = followersData ? t('followers_loaded', '✓ {n} followers loaded', { n: num(followersData.length) }) : '';
  followingStatus.textContent = followingData ? t('following_loaded', '✓ {n} following loaded', { n: num(followingData.length) }) : '';
  uploadStatus.classList.remove('error', 'warn');
  uploadZone.classList.remove('loaded', 'partial');
  if (followersData && followingData) {
    uploadZone.classList.add('loaded');
    uploadStatus.textContent = t('ready', 'Ready to analyze');
  } else if (followersData || followingData) {
    uploadZone.classList.add('partial');
    uploadStatus.textContent = !followersData
      ? t('need_followers', 'Still need followers file(s)')
      : t('need_following', 'Still need following file(s)');
    uploadStatus.classList.add('warn');
  } else {
    uploadStatus.textContent = '';
  }
  analyzeBtn.disabled = !(followersData && followingData);
  resetRow.hidden = !(followersData || followingData || analyzed);
}

// Messages about the latest drop: errors, skipped files, what a ZIP held.
// They live in their own element because updateZoneUI() rewrites the status
// lines every time, which used to erase every error before anyone saw it.
const dropNotes = [];

function note(text, level) {
  dropNotes.push({ text, level: level || 'warn' });
}

function showDropNotes() {
  uploadNote.replaceChildren(...dropNotes.map(n => {
    const line = document.createElement('div');
    line.className = 'drop-status' + (n.level === 'ok' ? '' : ' ' + n.level);
    line.textContent = n.text;   // file names are untrusted: text only
    return line;
  }));
}

const shortName = name => (name.length > 48 ? name.slice(0, 45) + '…' : name);

// The latest of a set of times, or 0. Only times Instagram wrote into an
// export ZIP are used: a loose file's date is when it was saved or unzipped
// on this device, which can be much later than the export itself.
function latestTime(times) {
  return times.reduce((max, t) => (Number.isFinite(t) && t > max ? t : max), 0);
}

// The ZIP reader (JSZip, ~100 KB, served from this site) is only fetched the
// first time someone adds a ZIP, so the page itself loads faster. Resolves to
// the library, or null if it could not be loaded.
let zipLibPromise = null;
function loadZipLib() {
  if (window['JSZip']) return Promise.resolve(window['JSZip']);
  if (!zipLibPromise) {
    zipLibPromise = new Promise(resolve => {
      const tag = document.createElement('script');
      tag.src = '/lib/jszip.min.js';
      tag.onload = () => resolve(window['JSZip'] || null);
      tag.onerror = () => { zipLibPromise = null; resolve(null); };   // allow a retry
      document.head.appendChild(tag);
    });
  }
  return zipLibPromise;
}

// Reads the followers and following lists out of an export ZIP without
// touching the analysis on screen. Throws if the file is not a readable ZIP.
async function readZipLists(file) {
  const ZipLib = await loadZipLib();
  if (!ZipLib) throw new Error('nozip');
  const zip = await ZipLib.loadAsync(await readFileAsArrayBuffer(file));
  const followerEntries = [];
  const followingEntries = [];

  zip.forEach((relativePath, entry) => {
    if (entry.dir) return;
    const kind = classifyPath(relativePath);
    if (kind === 'followers') followerEntries.push(entry);
    else if (kind === 'following') followingEntries.push(entry);
  });

  const preferConn = entries => {
    const preferred = entries.filter(e => /followers_and_following/i.test(e.name));
    return preferred.length ? preferred : entries;
  };

  const folFiles = preferConn(followerEntries);
  const fingFiles = preferConn(followingEntries);

  let followers = [];
  for (const entry of folFiles) {
    followers = mergeUsers(followers, parseFile(await entry.async('string'), entry.name));
  }
  let following = [];
  for (const entry of fingFiles) {
    following = mergeUsers(following, parseFile(await entry.async('string'), entry.name));
  }
  const date = latestTime(folFiles.concat(fingFiles).map(e => (e.date ? e.date.getTime() : 0)));
  return { followers, following, folCount: folFiles.length, fingCount: fingFiles.length, date };
}

// When the export on screen was made (0 if unknown). Used to put a
// comparison with another export in the right order.
let currentExportDate = 0;

// A ZIP is a whole export, so the lists it holds replace what was loaded.
// Returns why it didn't work (a fixed label for file_error), or '' if it did.
async function handleZip(file) {
  if (!(await loadZipLib())) {
    note(t('zip_lib_failed', '✗ ZIP support did not load. Unzip the export and add the followers and following files instead.'), 'error');
    return 'zip_reader_not_loaded';
  }
  try {
    const { followers: allFollowers, following: allFollowing, folCount, fingCount, date } = await readZipLists(file);

    if (allFollowers.length) followersData = allFollowers;
    if (allFollowing.length) followingData = allFollowing;
    if (allFollowers.length || allFollowing.length) currentExportDate = date;

    if (!allFollowers.length && !allFollowing.length) {
      note(t('zip_empty', '✗ No followers or following lists found in {file}. Export “Followers and following” from Instagram, then add that ZIP.', { file: shortName(file.name) }), 'error');
      return 'zip_without_lists';
    } else {
      const bits = [];
      if (allFollowers.length) bits.push(t('n_followers_files', '{n} followers file(s)', { n: num(folCount) }));
      if (allFollowing.length) bits.push(t('n_following_files', '{n} following file(s)', { n: num(fingCount) }));
      note(t('zip_read', '✓ Read {parts} from {file}', { parts: bits.join(t('and', ' and ')), file: shortName(file.name) }), 'ok');
      return '';
    }
  } catch (err) {
    note(t('zip_unreadable', '✗ Could not read {file}. Try unzipping it and adding the files inside.', { file: shortName(file.name) }), 'error');
    return 'zip_unreadable';
  }
}

async function processDrop(files) {
  // Files add up until you analyze them (so followers_1 and followers_2 can
  // be dropped one at a time). After an analysis, a drop begins a new one.
  if (analyzed) startOver();
  dropNotes.length = 0;
  const skipped = [];
  const problems = [];
  let zipRead = false;

  for (const file of files) {
    if (/\.zip$/i.test(file.name)) {
      const problem = await handleZip(file);
      if (problem) problems.push(problem); else zipRead = true;
      continue;
    }

    const kind = classifyPath(file.name);
    if (!kind) { skipped.push(file.name); continue; }

    try {
      const users = parseFile(await readFile(file), file.name);
      if (!users.length) {
        note(t('file_empty', '✗ No accounts found in {file}. Is it the right file?', { file: shortName(file.name) }), 'error');
        problems.push('no_accounts_in_file');
      } else {
        if (kind === 'followers') followersData = mergeUsers(followersData, users);
        else followingData = mergeUsers(followingData, users);
        currentExportDate = 0;   // loose files: when the export was made is unknown
      }
    } catch {
      note(t('file_unreadable', '✗ Could not read {file}.', { file: shortName(file.name) }), 'error');
      problems.push('file_unreadable');
    }
  }

  if (skipped.length) {
    const shown = skipped.slice(0, 3).map(shortName).join(', ');
    const more = skipped.length > 3 ? t('and_n_more', ' and {n} more', { n: num(skipped.length - 3) }) : '';
    note(t('files_ignored', 'Ignored {n} file(s) that are not followers or following lists: {files}.', { n: num(skipped.length), files: shown + more }), 'warn');
  }

  updateZoneUI();
  showDropNotes();
  uploadFile.value = '';   // lets the same file be picked again after a reset

  if (followersData && followingData && !filesReadyTracked) {
    filesReadyTracked = true;
    track('files_ready');
  }

  // At most one per attempt, and only if it left the visitor unable to analyze.
  // One loose list on its own is not an error: the other is usually next.
  if (!(followersData && followingData)) {
    let reason = problems[0];
    if (!reason && zipRead) reason = followersData ? 'following_missing' : 'followers_missing';
    if (!reason && skipped.length === files.length) reason = 'wrong_file';
    if (reason) track('file_error', { reason });
  }
}

// files_ready is counted once per analysis, not once per dropped file.
let filesReadyTracked = false;

// Drops are handled one at a time so two quick drops cannot interleave.
let dropQueue = Promise.resolve();

function handleIncomingFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return dropQueue;
  dropQueue = dropQueue.then(() => processDrop(files)).catch(() => {});
  return dropQueue;
}

// Clears everything on the page. The saved copy, if the visitor opted in to
// one, is left alone: that is controlled by the "Remember" checkbox.
function startOver() {
  followersData = null;
  followingData = null;
  ghostList = [];
  reverseList = [];
  mutualList = [];
  totals = { following: null, followers: null };
  analyzed = false;
  filesReadyTracked = false;
  currentExportDate = 0;
  resetCompare();

  dropNotes.length = 0;
  showDropNotes();
  resetInactiveEstimate();
  document.getElementById('results').style.display = 'none';
  document.getElementById('coffeeBanner').classList.remove('visible');
  ['searchGhosts', 'searchReverse', 'searchMutuals'].forEach(id => { document.getElementById(id).value = ''; });
  uploadFile.value = '';
  updateZoneUI();
}

resetBtn.addEventListener('click', startOver);

uploadFile.addEventListener('change', () => {
  if (uploadFile.files.length) handleIncomingFiles(uploadFile.files);
});
uploadZone.addEventListener('dragover', e => { e.preventDefault(); uploadZone.classList.add('drag-over'); });
uploadZone.addEventListener('dragleave', () => uploadZone.classList.remove('drag-over'));
uploadZone.addEventListener('drop', e => {
  e.preventDefault();
  uploadZone.classList.remove('drag-over');
  handleIncomingFiles(e.dataTransfer.files);
});

// Links that jump back up to the tool also flash the drop zone, so it's
// obvious where the file goes.
document.querySelectorAll('a[href="#tool"]').forEach(link => {
  link.addEventListener('click', e => {
    e.preventDefault();
    uploadZone.scrollIntoView({ behavior: 'smooth', block: 'center' });
    uploadZone.classList.add('drag-over');
    setTimeout(() => uploadZone.classList.remove('drag-over'), 900);
  });
});


function runAnalysis(options) {
  options = options || {};
  if (!followersData || !followingData) return;

  const followerSet  = new Set(followersData.map(u => u.username));
  const followingSet = new Set(followingData.map(u => u.username));

  ghostList   = followingData.filter(u => !followerSet.has(u.username));
  reverseList = followersData.filter(u => !followingSet.has(u.username));
  mutualList  = followingData.filter(u => followerSet.has(u.username));

  document.getElementById('statGhosts').textContent    = num(ghostList.length);
  document.getElementById('statReverse').textContent   = num(reverseList.length);
  document.getElementById('statMutuals').textContent   = num(mutualList.length);
  document.getElementById('statFollowing').textContent = num(followingData.length);
  document.getElementById('statFollowers').textContent = num(followersData.length);
  totals = { following: followingData.length, followers: followersData.length };
  analyzed = true;
  updateZoneUI();

  resetInactiveEstimate();
  resetCompare();
  document.getElementById('results').style.display = 'block';
  renderAllLists();
  document.getElementById('results').scrollIntoView({ behavior: 'smooth', block: 'start' });

  const incomplete = showRangeWarning();
  if (!options.fromRestore) {
    syncSavedAnalysis();
    track('analysis_completed');
    // Don't celebrate (or ask for a coffee over) results that look wrong.
    if (incomplete) document.getElementById('coffeeBanner').classList.remove('visible');
    else showSupportPrompts();
  }
}

// ── Incomplete exports ─────────────────────────────────────────────────────
//
// Instagram's export form usually starts on "last year", not "All time". An
// export made that way leaves out everyone who followed earlier, and they then
// look like people who don't follow back. If a list has no follow older than
// about a year before the export was made, it was probably cut short.
const YEAR_AND_A_BIT = 372 * 24 * 60 * 60 * 1000;

// Returns the oldest follow time if the list looks cut short, otherwise 0.
// exportDate is 0 when unknown (loose files, restored analyses); the newest
// follow is then the best stand-in.
function cutShortSince(list, exportDate) {
  let oldest = Infinity, newest = 0, dated = 0;
  for (const u of list) {
    if (!u.ts) continue;
    dated++;
    if (u.ts < oldest) oldest = u.ts;
    if (u.ts > newest) newest = u.ts;
  }
  if (dated < 3) return 0;   // too few dates to tell
  return (exportDate || newest) - oldest <= YEAR_AND_A_BIT ? oldest : 0;
}

// Shows or hides the warning above the results. Returns true if shown. Not
// reported to Analytics: it says something about the visitor's export.
function showRangeWarning() {
  const following = followingData || mergeUsers(ghostList.slice(), mutualList);
  const since = cutShortSince(currentFollowers(), currentExportDate) || cutShortSince(following, currentExportDate);
  document.getElementById('rangeWarning').hidden = !since;
  document.getElementById('rangeWarningText').textContent = since
    ? t('range_warning', 'One of its lists only goes back to {date}. If your account is older than that, people are missing, and some who do follow you can show up as not following you back. Before you unfollow anyone, export again with the date range set to All time.', { date: formatDay(since) })
    : '';
  return Boolean(since);
}

// The moment someone sees their results is when they are most grateful, so
// that is when the coffee prompts appear. The banner names how many accounts
// they just found; that number is only shown on the page, never sent anywhere.
function showSupportPrompts() {
  const n = ghostList.length;
  document.getElementById('bannerHook').textContent = n === 0
    ? t('hook_none', 'Everyone you follow follows you back. Nice.')
    : n === 1
      ? t('hook_one', 'You just found 1 account that doesn’t follow you back.')
      : t('hook_many', 'You just found {n} accounts that don’t follow you back.', { n: num(n) });
  setTimeout(() => document.getElementById('coffeeBanner').classList.add('visible'), 900);

  // Nudge the floating button open for a few seconds so phone visitors, who
  // cannot hover, see what the little cup is.
  const float = document.querySelector('.coffee-float');
  if (float) {
    setTimeout(() => float.classList.add('peek'), 2500);
    setTimeout(() => float.classList.remove('peek'), 8000);
  }
}

analyzeBtn.addEventListener('click', () => runAnalysis());

// Writes the analysis on screen to localStorage. Returns true if it was saved.
// Only call this through syncSavedAnalysis(), which checks the opt-in first.
function saveLastAnalysis() {
  try {
    const slim = {
      savedAt: Date.now(),
      counts: {
        ghosts: ghostList.length,
        reverse: reverseList.length,
        mutuals: mutualList.length,
        following: totals.following,
        followers: totals.followers
      },
      ghosts: ghostList,
      reverse: reverseList,
      mutuals: mutualList
    };
    const full = (followingData && followersData)
      ? Object.assign({}, slim, { following: followingData, followers: followersData })
      : slim;

    // Very large accounts: drop the two full lists and keep the three results.
    let raw = JSON.stringify(full);
    if (raw.length > STORAGE_MAX_BYTES) raw = JSON.stringify(slim);
    if (raw.length > STORAGE_MAX_BYTES) return false;

    localStorage.setItem(STORAGE_KEY, raw);
    return true;
  } catch { return false; }
}

function rememberEnabled() {
  try { return localStorage.getItem(REMEMBER_KEY) === '1'; } catch { return false; }
}

function setRemember(on) {
  try {
    if (on) localStorage.setItem(REMEMBER_KEY, '1');
    else localStorage.removeItem(REMEMBER_KEY);
  } catch {}
  rememberToggle.checked = on;
  rememberHint.textContent = on ? REMEMBER_HINT_ON : REMEMBER_HINT_OFF;
}

function forgetSavedAnalysis() {
  try { localStorage.removeItem(STORAGE_KEY); } catch {}
}

// Makes storage match the checkbox: save the analysis on screen if the
// visitor opted in, otherwise make sure nothing is stored.
function syncSavedAnalysis() {
  if (!rememberToggle.checked) { forgetSavedAnalysis(); return; }
  if (!saveLastAnalysis()) {
    setRemember(false);
    forgetSavedAnalysis();
    rememberHint.textContent = REMEMBER_HINT_FAILED;
  }
}

rememberToggle.addEventListener('change', () => {
  setRemember(rememberToggle.checked);
  syncSavedAnalysis();
});

function loadSavedAnalysis() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch { return null; }
}

// "Dismiss & clear": delete the saved copy and turn remembering back off, so
// the next analysis in this browser is not saved without a fresh opt-in.
function clearSavedAnalysis() {
  forgetSavedAnalysis();
  setRemember(false);
  document.getElementById('restoreBanner').classList.remove('visible');
}

function offerRestore() {
  const saved = loadSavedAnalysis();
  if (!saved || !Array.isArray(saved.ghosts) || !Array.isArray(saved.reverse)) return;
  const banner = document.getElementById('restoreBanner');
  const when = saved.savedAt ? new Date(saved.savedAt) : null;
  const whenStr = when ? when.toLocaleString(LOCALE, { dateStyle: 'medium', timeStyle: 'short' }) : '';
  const c = saved.counts || {};
  document.getElementById('restoreMeta').textContent =
    t('restore_meta', ' {ghosts} not following back · {mutuals} mutuals', {
      ghosts: num(c.ghosts != null ? c.ghosts : saved.ghosts.length),
      mutuals: num(c.mutuals != null ? c.mutuals : (saved.mutuals || []).length)
    }) + (whenStr ? t('restore_saved', ' · saved {when}', { when: whenStr }) : '');
  banner.classList.add('visible');

  document.getElementById('restoreBtn').onclick = () => {
    // Saved data is re-validated exactly like a freshly dropped file.
    ghostList = sanitizeUsers(saved.ghosts);
    reverseList = sanitizeUsers(saved.reverse);
    mutualList = sanitizeUsers(saved.mutuals);
    followingData = Array.isArray(saved.following) ? sanitizeUsers(saved.following) : null;
    followersData = Array.isArray(saved.followers) ? sanitizeUsers(saved.followers) : null;

    // Large analyses are saved without the two full lists, so the follower and
    // following totals fall back to the saved numbers (or a dash if unusable).
    const savedCount = v => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
    totals = {
      following: followingData ? followingData.length : savedCount(c.following),
      followers: followersData ? followersData.length : savedCount(c.followers)
    };
    document.getElementById('statGhosts').textContent    = num(ghostList.length);
    document.getElementById('statReverse').textContent   = num(reverseList.length);
    document.getElementById('statMutuals').textContent   = num(mutualList.length);
    document.getElementById('statFollowing').textContent = totals.following != null ? num(totals.following) : '—';
    document.getElementById('statFollowers').textContent = totals.followers != null ? num(totals.followers) : '—';

    resetInactiveEstimate();
    resetCompare();
    // A saved analysis does not record when its export was made.
    currentExportDate = 0;

    document.getElementById('results').style.display = 'block';
    renderAllLists();
    showRangeWarning();
    banner.classList.remove('visible');
    document.getElementById('results').scrollIntoView({ behavior: 'smooth', block: 'start' });
    analyzed = true;
    updateZoneUI();
  };
  document.getElementById('clearSavedBtn').onclick = clearSavedAnalysis;
}

// Nothing is kept without the opt-in. That includes analyses saved by older
// versions of this page, which saved automatically: those are removed here.
if (rememberEnabled()) {
  setRemember(true);
  offerRestore();
} else {
  forgetSavedAnalysis();
}

// The privacy note links to an FAQ answer; open it when it is the link target.
function openLinkedAnswer() {
  const target = location.hash ? document.getElementById(location.hash.slice(1)) : null;
  if (target && target.tagName === 'DETAILS') target.open = true;
}
window.addEventListener('hashchange', openLinkedAnswer);
openLinkedAnswer();

// Counted once per visit to the page, however the steps were opened.
let exportStepsTracked = false;
document.getElementById('exportGuide').addEventListener('toggle', e => {
  if (!e.target.open || exportStepsTracked) return;
  exportStepsTracked = true;
  track('export_steps_opened');
});


function renderList(list, listId, mode) {
  const el = document.getElementById(listId);
  const isReverse = mode === 'reverse';
  const isMutual = mode === 'mutual';
  if (list.length === 0) {
    const msg = isMutual ? t('empty_mutuals', 'No mutual follows found.')
      : isReverse ? t('empty_reverse', 'You follow everyone back!')
      : t('empty_ghosts', 'Everyone follows you back!');
    const emoji = isMutual ? '🤝' : isReverse ? '🤝' : '🎉';
    el.innerHTML = '<div class="empty-state"><div class="big">' + emoji + '</div>' + esc(msg) + '<br>' + esc(t('empty_or_search', '(or no matches found)')) + '</div>';
    return;
  }
  const cardClass = isMutual ? ' mutual-hover' : isReverse ? ' blue-hover' : '';
  const avatarClass = isMutual ? ' purple' : isReverse ? ' blue' : '';
  const metaLabel = isReverse ? t('meta_followed_you', 'Followed you') : t('meta_you_followed', 'You followed');
  fillList(el, list, (u, i) => userCardHTML(u, i, { cardClass, avatarClass, metaLabel }));
}

// Draws a list a page at a time. Drawing thousands of rows at once froze phones
// for seconds and pushed the buttons under the list out of reach. Search, copy
// and CSV always work on the whole list, not just the rows drawn so far.
const ROWS_FIRST = 100;
const ROWS_MORE = 200;
function fillList(el, list, rowHTML) {
  el.innerHTML = list.slice(0, ROWS_FIRST).map(rowHTML).join('');
  let drawn = Math.min(ROWS_FIRST, list.length);
  if (drawn === list.length) return;

  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'more-btn';
  const label = () => {
    more.textContent = t('show_more', 'Show {n} more ({left} left)', { n: num(Math.min(ROWS_MORE, list.length - drawn)), left: num(list.length - drawn) });
  };
  more.addEventListener('click', () => {
    more.insertAdjacentHTML('beforebegin', list.slice(drawn, drawn + ROWS_MORE).map(rowHTML).join(''));
    // Keyboard users continue from the first new row.
    el.children[drawn].querySelector('a').focus({ preventScroll: true });
    drawn = Math.min(drawn + ROWS_MORE, list.length);
    if (drawn === list.length) more.remove(); else label();
  });
  label();
  el.append(more);
}

// The one card template, used by every list. Everything that came from an
// export file is escaped here, so no caller can put raw file text in the page.
function userCardHTML(u, i, opts) {
  const o = opts || {};
  return `
    <div class="user-card${o.cardClass || ''}" style="animation-delay:${Math.min(i * 0.02, 0.5)}s">
      <div class="user-info">
        <div class="user-avatar${o.avatarClass || ''}">${esc(u.username.charAt(0).toUpperCase())}</div>
        <div>
          <div class="username">@${esc(u.username)}</div>
          ${u.date ? `<div class="user-meta">${esc(o.metaLabel)} ${esc(u.date)}</div>` : ''}
        </div>
      </div>
      <a class="user-link" href="${esc(u.href)}" target="_blank" rel="noopener">${esc(t('view_profile', 'View Profile ↗'))}</a>
    </div>`;
}

document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach(b => { b.classList.remove('active'); b.setAttribute('aria-selected', 'false'); });
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    btn.setAttribute('aria-selected', 'true');
    document.getElementById('panel-' + btn.dataset.tab).classList.add('active');
  });
});


// ── Search, filter and sort ────────────────────────────────────────────────

const LISTS = {
  ghosts:  { search: 'searchGhosts',  sort: 'sortGhosts',  count: 'countGhosts',  el: 'listGhosts',  mode: 'ghost',   get: () => ghostList },
  reverse: { search: 'searchReverse', sort: 'sortReverse', count: 'countReverse', el: 'listReverse', mode: 'reverse', get: () => reverseList },
  mutuals: { search: 'searchMutuals', sort: 'sortMutuals', count: 'countMutuals', el: 'listMutuals', mode: 'mutual',  get: () => mutualList }
};

// Array sort is stable, so accounts with no date keep the export's own order.
function sortUsers(list, mode) {
  const out = list.slice();
  if (mode === 'az')          out.sort((a, b) => a.username.localeCompare(b.username));
  else if (mode === 'za')     out.sort((a, b) => b.username.localeCompare(a.username));
  else if (mode === 'oldest') out.sort((a, b) => (a.ts || Infinity) - (b.ts || Infinity));
  else                        out.sort((a, b) => (b.ts || 0) - (a.ts || 0));   // newest first
  return out;
}

// The accounts currently on screen for one list, after search and sort.
function visibleList(name) {
  const cfg = LISTS[name];
  const q = document.getElementById(cfg.search).value.toLowerCase();
  const list = cfg.get().filter(u => u.username.includes(q));
  return sortUsers(list, document.getElementById(cfg.sort).value);
}

function renderNamedList(name) {
  renderList(visibleList(name), LISTS[name].el, LISTS[name].mode);
}

function renderAllLists() {
  for (const name of Object.keys(LISTS)) {
    document.getElementById(LISTS[name].count).textContent = num(LISTS[name].get().length);
    renderNamedList(name);
  }
}

for (const name of Object.keys(LISTS)) {
  document.getElementById(LISTS[name].search).addEventListener('input', () => renderNamedList(name));
  document.getElementById(LISTS[name].sort).addEventListener('change', () => renderNamedList(name));
}


// ── Copy usernames ─────────────────────────────────────────────────────────

// Copies what is on screen, so a search narrows what gets copied. The comparison lists have no search, so they
// copy in full.
async function copyUsernames(name, btn) {
  const list = COMPARE_LISTS[name] ? COMPARE_LISTS[name]() : visibleList(name);
  const text = list.map(u => '@' + u.username).join('\n');
  const label = btn.dataset.label || (btn.dataset.label = btn.textContent);
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    // Older browsers: copy from a hidden text box instead.
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
    document.body.appendChild(ta);
    ta.select();
    try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
  }
  btn.textContent = ok ? t('copied', '✓ Copied {n}', { n: num(list.length) }) : t('copy_failed', '✗ Copy failed');
  clearTimeout(btn._reset);
  btn._reset = setTimeout(() => { btn.textContent = label; }, 1800);
  if (ok) track('copy_usernames', { list: name });
}

document.querySelectorAll('[data-copy]').forEach(btn => {
  btn.addEventListener('click', () => copyUsernames(btn.dataset.copy, btn));
});


// ── Who unfollowed you ─────────────────────────────────────────────────────
//
// Compares the followers in an older export with the followers on screen.
// Anyone in the older list but not the newer one unfollowed you (or
// deactivated their account); anyone only in the newer one is a new follower.
// Like everything else, the older export is read on this device only.

let unfollowedList = [];
let newFollowerList = [];
let compareRunning = false;

const COMPARE_LISTS = { unfollowed: () => unfollowedList, newfollowers: () => newFollowerList };

const compareZone = document.getElementById('compareZone');
const compareFile = document.getElementById('compareFile');
const compareStatus = document.getElementById('compareStatus');

// The followers in the analysis on screen. A large saved analysis keeps only
// the three result lists, but everyone who follows you is either a mutual or
// someone you don't follow back, so the full list can be rebuilt from those.
function currentFollowers() {
  return followersData || mergeUsers(reverseList.slice(), mutualList);
}

// Reads an older export (a ZIP, or loose followers files) without touching
// the analysis on screen.
async function readOlderExport(files) {
  let followers = [];
  let date = 0;
  for (const file of files) {
    if (/\.zip$/i.test(file.name)) {
      const lists = await readZipLists(file);
      followers = mergeUsers(followers, lists.followers);
      date = latestTime([date, lists.date]);
    } else if (classifyPath(file.name) === 'followers') {
      followers = mergeUsers(followers, parseFile(await readFile(file), file.name));
    }
  }
  return { followers, date };
}

const formatDay = time => new Date(time).toLocaleDateString(LOCALE, { year: 'numeric', month: 'short', day: 'numeric' });

function setCompareStatus(text, level) {
  compareStatus.textContent = text;
  compareStatus.className = 'drop-status' + (level ? ' ' + level : '');
}

async function runCompare(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length || compareRunning) return;
  compareRunning = true;
  setCompareStatus(t('reading', 'Reading…'), 'warn');
  try {
    const older = await readOlderExport(files);
    if (!older.followers.length) {
      setCompareStatus(t('compare_no_followers', '✗ No followers list found. Add an Instagram export ZIP, or its followers_1 file.'), 'error');
      return;
    }

    // Put the two exports in time order. If the added one turns out to be
    // newer than the one on screen, compare the other way round.
    let before = older.followers, after = currentFollowers();
    let beforeDate = older.date, afterDate = currentExportDate;
    if (beforeDate && afterDate && beforeDate > afterDate) {
      [before, after] = [after, before];
      [beforeDate, afterDate] = [afterDate, beforeDate];
    }

    const afterSet = new Set(after.map(u => u.username));
    const beforeSet = new Set(before.map(u => u.username));
    unfollowedList = before.filter(u => !afterSet.has(u.username));
    newFollowerList = after.filter(u => !beforeSet.has(u.username));

    showCompareResults(beforeDate, afterDate);
    const since = cutShortSince(older.followers, older.date);
    const warning = document.getElementById('compareWarning');
    warning.hidden = !since;
    warning.textContent = since
      ? t('compare_range_warning', 'The export you added only goes back to {date}. If your account is older than that, these lists may be wrong. Compare exports made with All time.', { date: formatDay(since) })
      : '';
    track('compare_completed');
  } catch {
    setCompareStatus(t('compare_unreadable', '✗ Could not read that file. Try the ZIP Instagram sent you, or unzip it and add followers_1.'), 'error');
  } finally {
    compareRunning = false;
    compareFile.value = '';
  }
}

function showCompareResults(beforeDate, afterDate) {
  const n = unfollowedList.length, m = newFollowerList.length;
  const since = beforeDate ? t('since_date', 'Since {date}', { date: formatDay(beforeDate) }) : t('since_older', 'Since your older export');
  const until = beforeDate && afterDate ? t('compared_with', ' (compared with {date})', { date: formatDay(afterDate) }) : '';
  document.getElementById('compareSummary').textContent = since + until;
  document.getElementById('statUnfollowed').textContent = num(n);
  document.getElementById('statNewFollowers').textContent = num(m);
  document.getElementById('countUnfollowed').textContent = num(n);

  const card = (u, i, avatarClass) => userCardHTML(u, i, { cardClass: ' compare-row', avatarClass, metaLabel: t('meta_followed_you', 'Followed you') });
  const unfollowedEl = document.getElementById('listUnfollowed');
  if (n) fillList(unfollowedEl, unfollowedList, (u, i) => card(u, i, ' orange'));
  else unfollowedEl.innerHTML = '<div class="empty-state"><div class="big">🎉</div>' + esc(t('empty_unfollowed', 'Nobody unfollowed you in that time.')) + '</div>';
  const newEl = document.getElementById('listNewFollowers');
  if (m) fillList(newEl, newFollowerList, (u, i) => card(u, i, ' green'));
  else newEl.innerHTML = '<div class="empty-state">' + esc(t('empty_new_followers', 'No new followers in that time.')) + '</div>';

  document.getElementById('compareStart').hidden = true;
  document.getElementById('compareResults').hidden = false;
}

function resetCompare() {
  unfollowedList = [];
  newFollowerList = [];
  setCompareStatus('');
  document.getElementById('countUnfollowed').textContent = '';
  document.getElementById('listUnfollowed').innerHTML = '';
  document.getElementById('listNewFollowers').innerHTML = '';
  document.getElementById('compareStart').hidden = false;
  document.getElementById('compareResults').hidden = true;
}

compareFile.addEventListener('change', () => runCompare(compareFile.files));
compareZone.addEventListener('dragover', e => { e.preventDefault(); compareZone.classList.add('drag-over'); });
compareZone.addEventListener('dragleave', () => compareZone.classList.remove('drag-over'));
compareZone.addEventListener('drop', e => {
  e.preventDefault();
  compareZone.classList.remove('drag-over');
  runCompare(e.dataTransfer.files);
});
document.getElementById('compareAgain').addEventListener('click', resetCompare);
document.getElementById('exportUnfollowed').addEventListener('click', () => { exportCSV(unfollowedList, t('csv_unfollowed', 'unfollowed_you.csv')); track('csv_export', { list: 'unfollowed' }); });
document.getElementById('exportNewFollowers').addEventListener('click', () => { exportCSV(newFollowerList, t('csv_new_followers', 'new_followers.csv')); track('csv_export', { list: 'newfollowers' }); });

// Usernames and links are validated, so only the free-text date needs care:
// quote it, and stop a spreadsheet from running it as a formula.
function csvText(value) {
  let s = String(value == null ? '' : value);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

function exportCSV(list, filename) {
  const csv = ['username,instagram_url,date', ...list.map(u => `${u.username},${u.href},${csvText(u.date)}`)].join('\n');
  const a = Object.assign(document.createElement('a'), {
    href: URL.createObjectURL(new Blob([csv], { type: 'text/csv' })),
    download: filename
  });
  a.click();
}

document.getElementById('exportGhosts').addEventListener('click',  () => { exportCSV(ghostList,   t('csv_ghosts', 'not_following_back.csv')); track('csv_export', { list: 'ghosts' }); });
document.getElementById('exportReverse').addEventListener('click', () => { exportCSV(reverseList, t('csv_reverse', 'not_followed_back.csv')); track('csv_export', { list: 'reverse' }); });
document.getElementById('exportMutuals').addEventListener('click', () => { exportCSV(mutualList,  t('csv_mutuals', 'mutuals.csv'));           track('csv_export', { list: 'mutuals' }); });

document.getElementById('bannerDismiss').addEventListener('click', () => {
  document.getElementById('coffeeBanner').classList.remove('visible');
  track('coffee_banner_dismissed');
});

// Every Buy me a coffee link carries data-coffee="<where it is on the page>",
// so the reports show which placement people actually click. Listening on the
// document also covers the floating button, which comes after this script.
document.addEventListener('click', e => {
  const link = e.target.closest('[data-coffee]');
  if (link) track('coffee_click', { placement: link.dataset.coffee });
});

// Always share the home page, not whatever #section the visitor is on.
const SHARE_URL = t('share_url', 'https://followeranalyzer.io/');

document.querySelectorAll('[data-share]').forEach(btn => {
  btn.addEventListener('click', () => {
    const text = t('share_text', 'I just found out who doesn’t follow me back on Instagram using Follower Analyzer — runs entirely in your browser, no login needed.');
    if (navigator.share) {
      track('share_click', { method: 'native', placement: btn.dataset.share });
      navigator.share({ title: 'Follower Analyzer', text, url: SHARE_URL }).catch(() => {});
    } else {
      track('share_click', { method: 'twitter', placement: btn.dataset.share });
      const tweetUrl = 'https://twitter.com/intent/tweet?text=' + encodeURIComponent(text + ' ' + SHARE_URL);
      window.open(tweetUrl, '_blank', 'noopener');
    }
  });
});


// ── Inactive accounts ──────────────────────────────────────────────────────
//
// Instagram's export still lists accounts that were deactivated or deleted,
// but the app leaves them out of the Following count on your profile. So the
// export's count minus the profile's count is roughly how many accounts you
// follow are inactive. They can't follow you back, so they all sit on the
// "not following you back" list. The number typed in is only used here.

const appFollowingInput = document.getElementById('appFollowing');
const inactiveResult = document.getElementById('inactiveResult');
let inactiveTracked = false;

function setInactiveResult(text, level) {
  inactiveResult.textContent = text;
  inactiveResult.className = 'inactive-result' + (level ? ' ' + level : '');
}

function updateInactiveEstimate() {
  const exportCount = totals.following;
  const raw = appFollowingInput.value.trim();
  if (!raw || exportCount == null) { setInactiveResult(''); return; }

  const appCount = Number(raw);
  if (!Number.isInteger(appCount) || appCount < 0) {
    setInactiveResult(t('inactive_invalid', 'Enter the number shown under Following on your Instagram profile.'), 'warn');
    return;
  }

  const gap = exportCount - appCount;
  if (gap > 0 && gap <= ghostList.length) {
    setInactiveResult(t('inactive_some', 'About {gap} of the {total} accounts on this list are probably inactive. Instagram’s export still lists them, but your profile doesn’t count them.', { gap: num(gap), total: num(ghostList.length) }), 'ok');
  } else if (gap > 0) {
    setInactiveResult(t('inactive_too_many', 'Your export lists {gap} more accounts than Instagram shows, more than this whole list. You’ve probably unfollowed people since you exported.', { gap: num(gap) }), 'warn');
  } else if (gap === 0) {
    setInactiveResult(t('inactive_match', 'Your export matches Instagram exactly, so the accounts on this list are probably all active.'), 'ok');
  } else {
    setInactiveResult(t('inactive_fewer', 'Instagram shows {gap} more than your export. You’ve probably followed people since you exported, or the export’s date range wasn’t All time.', { gap: num(-gap) }), 'warn');
  }

  if (!inactiveTracked) { inactiveTracked = true; track('inactive_estimate'); }
}

// Called whenever the lists on screen are replaced.
function resetInactiveEstimate() {
  appFollowingInput.value = '';
  setInactiveResult('');
  inactiveTracked = false;
  document.getElementById('exportFollowingCount').textContent = totals.following != null ? num(totals.following) : '';
  // The estimate needs the export's Following count and at least one account
  // on the list.
  document.getElementById('inactiveEstimate').hidden = totals.following == null || !ghostList.length;
  document.getElementById('inactiveCard').hidden = !ghostList.length;
}

appFollowingInput.addEventListener('input', updateInactiveEstimate);
