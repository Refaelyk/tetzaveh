// app.js — פרשת תצווה: תרגול קריאה לבר מצווה.
// Static, dependency-free. Talks to player.js (YouTube), recording.js (the
// reader's recording from a file on this device) and match.js (speech
// comparison) through their small exported interfaces.
import { createPlayer } from './player.js';
import { createFilePlayer, loadRecording, removeRecording, saveRecording, toBlob } from './recording.js';
import { audioContext, decode, openReference } from './audio.js';
import { RATE, judge } from './compare.js';
import { matchHypotheses, scorePercent, matchMessage, WORDS_ONLY_NOTICE } from './match.js';

const $ = (id) => document.getElementById(id);

const LS_KEY = 'tetzaveh.v1';
const SECTION_LABEL = {
  rishon: 'עלייה ראשונה', sheni: 'עלייה שנייה', shlishi: 'עלייה שלישית', revii: 'עלייה רביעית',
  hamishi: 'עלייה חמישית', shishi: 'עלייה שישית', shvii: 'עלייה שביעית', maftir: 'מפטיר',
};
const SIZE_VALUES = ['1', '2', '3', '4', 'all'];
const DEFAULT_SETTINGS = {
  date: '2027-02-20',
  focus: 'rishon',
  tolerance: 1,
  speechCheck: true,
  autoStart: true,
  adaptive: true,
  showNikud: false,
  mode: 'listen',
  size: '1',
  speed: 1,
};

let DATA = null;           // parsed data.json (or null until/if it loads)
let store = loadStore();   // { settings, progress, days, stats }
let view = 'home';
let player = null;         // lazily created player (YouTube or the local file)
let recordingUrl = null;   // the reader's recording from this device, if one was chosen
let reference = null;      // (t0, t1) -> its sound between two times, for the check
let recognition = null;    // active SpeechRecognition instance, if any
let mediaRecorder = null;  // active MediaRecorder, if any
let micStream = null;

const cur = {              // transient practice-view state (not persisted)
  sectionId: null,
  chunkIndex: 0,
  lastCheck: null,         // {w0, results:[{status}], ...} for the chunk just checked
  recordedBlobUrl: null,
  attemptKind: null,       // 'speech' | 'record' | null — what the pending rating is for
  busy: false,             // true while listening/checking/recording (disables conflicting actions)
  attemptedKeys: new Set(),// chunk keys attempted this session — gates "listen" first in test mode
};

// ---------- storage ----------

function loadStore() {
  let parsed = {};
  try {
    parsed = JSON.parse(localStorage.getItem(LS_KEY) || '{}') || {};
  } catch { parsed = {}; }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};
  return cleanStore(parsed);
}

// (function declarations: loadStore() runs while the module is still loading)
function isObj(x) { return !!x && typeof x === 'object' && !Array.isArray(x); }
function num(x, min, max, fallback) {
  return typeof x === 'number' && Number.isFinite(x) ? Math.min(max, Math.max(min, x)) : fallback;
}

// Whatever is in storage, only well-formed values get into the app.
function cleanStore(raw) {
  const s = isObj(raw.settings) ? raw.settings : {}, d = DEFAULT_SETTINGS;
  const oneOf = (v, list, fallback) => (list.includes(v) ? v : fallback);
  const bool = (k) => (typeof s[k] === 'boolean' ? s[k] : d[k]);
  const settings = {
    date: /^\d{4}-\d{2}-\d{2}$/.test(s.date) ? s.date : d.date,
    focus: oneOf(s.focus, Object.keys(SECTION_LABEL), d.focus),
    tolerance: num(s.tolerance, 0.75, 1.3, d.tolerance),
    speechCheck: bool('speechCheck'), autoStart: bool('autoStart'),
    adaptive: bool('adaptive'), showNikud: bool('showNikud'),
    mode: oneOf(s.mode, ['listen', 'together', 'test'], d.mode),
    size: oneOf(s.size, SIZE_VALUES, d.size),
    speed: num(s.speed, 0.5, 2, d.speed),
  };
  const progress = {}, days = {};
  for (const id of Object.keys(SECTION_LABEL)) {
    const p = isObj(raw.progress) ? raw.progress[id] : null;
    if (!isObj(p)) continue;
    progress[id] = { verses: {} };
    if (Number.isInteger(p.word) && p.word >= 0) progress[id].word = p.word;
    for (const [ref, v] of Object.entries(isObj(p.verses) ? p.verses : {})) {
      const m = num(v?.m, 0, 1, null);
      if (m !== null) progress[id].verses[ref] = { m, updated: num(v.updated, 0, Infinity, 0) };
    }
  }
  for (const [k, v] of Object.entries(isObj(raw.days) ? raw.days : {})) {
    const sec = num(v?.sec, 0, 86400, null);
    if (sec !== null) days[k] = { sec };
  }
  return { settings, progress, days, stats: { attempts: num(raw.stats?.attempts, 0, 1e9, 0) } };
}

// Another tab saved: take over its progress, so neither tab overwrites the other.
function syncFromStorage() {
  const fresh = loadStore();
  store.progress = fresh.progress; store.days = fresh.days; store.stats = fresh.stats;
  if (view === 'practice') return;
  store.settings = fresh.settings;
  if (view === 'home') renderHome();
  if (view === 'progress') renderProgress();
  if (view === 'settings') renderSettings();
}
window.addEventListener('storage', (e) => { if (e.key === LS_KEY || e.key === null) syncFromStorage(); });

function saveStore() {
  try { localStorage.setItem(LS_KEY, JSON.stringify(store)); } catch { /* storage full/unavailable: keep going in-memory */ }
}

function sectionProgress(id) {
  if (!store.progress[id] || typeof store.progress[id] !== 'object') {
    store.progress[id] = { verses: {} };
  }
  if (!store.progress[id].verses || typeof store.progress[id].verses !== 'object') {
    store.progress[id].verses = {};
  }
  return store.progress[id];
}

// ---------- small helpers ----------

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function addPracticeSeconds(sec) {
  if (!sec || sec <= 0) return;
  const k = todayKey();
  if (!store.days[k] || typeof store.days[k] !== 'object') store.days[k] = { sec: 0 };
  store.days[k].sec = (store.days[k].sec || 0) + sec;
  saveStore();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function toast(msg, ms = 2800) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._h);
  toast._h = setTimeout(() => { t.hidden = true; }, ms);
}

// Hebrew numerals for verse references, e.g. heb(28)+" "+heb(5) -> "כח ה".
function heb(n) {
  n = Number(n);
  if (!n || n < 1) return '';
  const HUNDREDS = ['', 'ק', 'ר', 'ש', 'ת'];
  const TENS = ['', 'י', 'כ', 'ל', 'מ', 'נ', 'ס', 'ע', 'פ', 'צ'];
  const ONES = ['', 'א', 'ב', 'ג', 'ד', 'ה', 'ו', 'ז', 'ח', 'ט'];
  let rest = n;
  let out = '';
  while (rest >= 400) { out += 'ת'; rest -= 400; }
  out += HUNDREDS[Math.floor(rest / 100)];
  rest %= 100;
  if (rest === 15) { out += 'טו'; rest = 0; }
  else if (rest === 16) { out += 'טז'; rest = 0; }
  else {
    out += TENS[Math.floor(rest / 10)];
    rest %= 10;
    out += ONES[rest];
  }
  if (out.length > 1) return out.slice(0, -1) + '״' + out.slice(-1);
  return out + '׳';
}

function hebRef(ref) {
  const [c, v] = String(ref).split(':');
  return v ? `${heb(c)} ${heb(v)}` : heb(c);
}

function sectionById(id) {
  return DATA && DATA.sections.find((s) => s.id === id);
}

// Flat word list for a section: [{d,n,u,t,c, vi, wi, verseRef, verseBrk}]
function flatWords(section) {
  if (section._flat) return section._flat;
  const flat = [];
  section.verses.forEach((v, vi) => {
    v.w.forEach((w, wi) => {
      flat.push({ ...w, vi, wi, verseRef: v.ref, verseBrk: v.brk });
    });
  });
  section._flat = flat;
  // verse -> [start,end) in flat index space
  let idx = 0;
  section._verseRanges = section.verses.map((v) => {
    const a = idx; idx += v.w.length; return [a, idx];
  });
  return flat;
}

// Chunk list for a section at a given size ('1'..'4' verses, or 'all').
// Returns { list: [{v0,v1,w0,w1}], wordChunk: Int32Array mapping flat word idx -> chunk idx }
function chunksFor(section, size) {
  flatWords(section);
  section._chunkCache ||= {};
  if (section._chunkCache[size]) return section._chunkCache[size];
  const nVerses = section.verses.length;
  const list = [];
  if (size === 'all') {
    list.push({ v0: 0, v1: nVerses });
  } else {
    const n = Math.max(1, Math.min(4, parseInt(size, 10) || 1));
    for (let v0 = 0; v0 < nVerses; v0 += n) {
      list.push({ v0, v1: Math.min(nVerses, v0 + n) });
    }
  }
  const [firstStart] = section._verseRanges[0];
  const lastEnd = section._verseRanges[nVerses - 1][1];
  for (const c of list) {
    c.w0 = section._verseRanges[c.v0][0];
    c.w1 = section._verseRanges[c.v1 - 1][1];
  }
  const wordChunk = new Array(lastEnd - firstStart);
  list.forEach((c, ci) => { for (let i = c.w0; i < c.w1; i++) wordChunk[i] = ci; });
  const result = { list, wordChunk };
  section._chunkCache[size] = result;
  return result;
}

function mastery(sectionId) {
  const s = sectionById(sectionId);
  if (!s) return 0;
  const p = sectionProgress(sectionId);
  const vals = s.verses.map((v) => p.verses[v.ref]?.m || 0);
  if (!vals.length) return 0;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

function weakestChunk(section, size) {
  const { list } = chunksFor(section, size);
  const p = sectionProgress(section.id);
  let best = 0, bestM = Infinity;
  list.forEach((c, i) => {
    let sum = 0;
    for (let vi = c.v0; vi < c.v1; vi++) sum += p.verses[section.verses[vi].ref]?.m || 0;
    const avg = sum / (c.v1 - c.v0);
    if (avg < bestM) { bestM = avg; best = i; }
  });
  return best;
}

// ---------- routing ----------

function switchView(name) {
  const moved = view !== name;
  if (view === 'practice' && name !== 'practice') stopActivity();
  view = name;
  for (const el of document.querySelectorAll('.view')) el.hidden = el.id !== `v-${name}`;
  for (const b of document.querySelectorAll('#tabs [data-view]')) {
    b.setAttribute('aria-current', String(b.dataset.view === name));
  }
  $('back').hidden = name !== 'practice';
  if (name !== 'practice') $('title').textContent = 'פרשת תצווה';
  if (name === 'home') renderHome();
  if (name === 'progress') renderProgress();
  if (name === 'settings') renderSettings();
  if (name === 'practice') renderPractice();
  $('tabs').hidden = name === 'practice'; // room for the aliya's name; the back arrow leads home
  if (moved) $('title').focus({ preventScroll: true });
  window.scrollTo(0, 0);
}

function openPractice(sectionId) {
  if (!sectionById(sectionId)) return;
  cur.sectionId = sectionId;
  cur.chunkIndex = chunkIndexAt(sectionProgress(sectionId).word);
  cur.lastCheck = null;
  cur.attemptedKeys = new Set();
  switchView('practice');
}

// ---------- home view ----------

function renderCountdown() {
  // whole calendar days, so a clock change can't add or lose one
  const [y, m, d] = store.settings.date.split('-').map(Number);
  const now = new Date();
  const diffDays = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
  $('count').textContent = diffDays > 0 ? String(diffDays) : diffDays === 0 ? 'היום' : '—';
}

function renderHome() {
  renderCountdown();
  if (!DATA) {
    $('focusName').textContent = 'טוען נתונים…';
    $('focusSub').textContent = '';
    $('aliyotList').innerHTML = '';
    $('dataNote').hidden = false;
    $('dataNote').textContent = 'לא נמצא כרגע קובץ הנתונים של הפרשה (data.json). אפשר לנסות שוב מאוחר יותר.';
    $('bGoFocus').disabled = true;
    return;
  }
  $('dataNote').hidden = true;
  const focusId = store.settings.focus && sectionById(store.settings.focus) ? store.settings.focus : DATA.sections[0].id;
  const focusSection = sectionById(focusId);
  $('focusName').textContent = SECTION_LABEL[focusId] || focusSection.title;
  $('focusSub').textContent = `${focusSection.verses.length} פסוקים · שליטה ${Math.round(mastery(focusId) * 100)}%`;
  $('bGoFocus').disabled = false;
  $('bGoFocus').onclick = () => openPractice(focusId);

  const list = $('aliyotList');
  list.innerHTML = '';
  for (const s of DATA.sections) {
    const m = Math.round(mastery(s.id) * 100);
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'card';
    card.setAttribute('role', 'listitem');
    card.innerHTML = `
      <span class="nm">${escapeHtml(SECTION_LABEL[s.id] || s.title)}${s.id === focusId ? '<span class="focustag">במוקד</span>' : ''}</span>
      <span class="sub">${s.verses.length} פסוקים</span>
      <span class="meter"><b>${m}%</b><span class="bar"><i style="width:${m}%"></i></span></span>`;
    card.onclick = () => openPractice(s.id);
    list.appendChild(card);
  }
}

// ---------- practice view: text rendering ----------

function currentSection() { return sectionById(cur.sectionId); }
function chunkKey() { return `${cur.sectionId}:${store.settings.size}:${cur.chunkIndex}`; }

function chunkIndexAt(word) {
  const { wordChunk } = chunksFor(currentSection(), store.settings.size);
  return wordChunk[Number.isInteger(word) ? word : 0] ?? 0;
}

// Every move to another chunk goes through here, so that nothing keeps
// playing or listening for the chunk we just left.
function goToChunk(index) {
  stopActivity();
  cur.chunkIndex = Math.max(0, index);
  cur.lastCheck = null;
  const c = chunksFor(currentSection(), store.settings.size).list[cur.chunkIndex];
  if (c) { sectionProgress(cur.sectionId).word = c.w0; saveStore(); }
  renderPractice();
}

function setSize(size) {
  const w0 = chunksFor(currentSection(), store.settings.size).list[cur.chunkIndex].w0;
  store.settings.size = size;
  goToChunk(chunkIndexAt(w0));
}

function renderPractice() {
  teardownResultUI();
  const section = currentSection();
  if (!section) { switchView('home'); return; }
  $('title').textContent = SECTION_LABEL[section.id] || section.title;

  // reflect settings into the mode/size/speed/toggle controls
  setPressed('#modesRow [data-mode]', 'mode', store.settings.mode);
  setPressed('#sizeRow [data-size]', 'size', store.settings.size);
  showSpeed();
  $('bModeStam').setAttribute('aria-pressed', String(!store.settings.showNikud));
  $('bModeNikud').setAttribute('aria-pressed', String(!!store.settings.showNikud));

  const { list } = chunksFor(section, store.settings.size);
  cur.chunkIndex = Math.min(cur.chunkIndex, list.length - 1);
  renderText();
  renderChunkInfo();
  updateListenAvailability(true);
  // Reading along with the reader can't be checked automatically (the
  // microphone hears both voices), so that mode ends in self-rating.
  $('bCheck').hidden = store.settings.mode === 'together';
  document.querySelector('.checknote').textContent = canCheckSound()
    ? 'הבדיקה משווה את הקול לקורא ויכולה לטעות. את הניגון היא לא בודקת.' : WORDS_ONLY_NOTICE;
  if (!cur.busy) $('bListen').innerHTML = listenLabel();
  scrollChunkIntoView();
  ensurePlayer(); // load ahead, so the first tap can start playback directly
}

const ICON_PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg> ';
const ICON_STOP = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg> ';
const listenLabel = () => ICON_PLAY + (store.settings.mode === 'together' ? 'קוראים יחד' : 'שמע');

function scrollChunkIntoView() {
  const c = chunksFor(currentSection(), store.settings.size).list[cur.chunkIndex];
  scrollBoxTo($('txt').querySelector(`.w[data-i="${c.w0}"]`), true);
}

// Scrolls only the text box, never the page.
function scrollBoxTo(node, toTop = false) {
  if (!node) return;
  const box = $('scrollBox');
  const b = box.getBoundingClientRect(), n = node.getBoundingClientRect();
  const margin = n.height * 0.6;
  if (toTop || n.top < b.top + margin || n.bottom > b.bottom - margin) {
    box.scrollBy({ top: n.top - b.top - margin, behavior: scrollBehavior() });
  }
}

// In "מבחן" (test) mode, listening is held back until a reading attempt was
// made for this chunk — otherwise it isn't much of a test. All other modes
// leave listening free at any time.
function updateListenAvailability(andSetStatus) {
  const testGate = store.settings.mode === 'test' && !cur.attemptedKeys.has(chunkKey());
  $('bListen').disabled = testGate;
  $('bListen').title = testGate ? 'במצב מבחן: קודם מנסים לקרוא לבד, ואז אפשר לשמוע.' : '';
  if (andSetStatus) {
    setStatus(testGate
      ? 'במצב מבחן: נסה לקרוא קודם בעצמך עם „עכשיו אני”, ורק אחר כך אפשר לשמוע.'
      : store.settings.mode === 'together'
        ? 'לחץ „קוראים יחד” וקרא יחד עם הקורא, באותו הקצב.'
        : 'לחץ „שמע” כדי לשמוע את הקורא, ואחר כך „עכשיו אני” כדי לחזור אחריו.', '');
  }
  return testGate;
}

function setPressed(selector, key, value) {
  for (const b of document.querySelectorAll(selector)) {
    b.setAttribute('aria-pressed', String(b.dataset[key] === String(value)));
  }
}

function renderChunkInfo() {
  const section = currentSection();
  const { list } = chunksFor(section, store.settings.size);
  const c = list[cur.chunkIndex];
  const v0ref = hebRef(section.verses[c.v0].ref);
  const v1ref = hebRef(section.verses[c.v1 - 1].ref);
  const range = c.v1 - c.v0 > 1 ? `${v0ref}–${v1ref}` : v0ref;
  $('chunkInfo').innerHTML = `קטע <b>${cur.chunkIndex + 1}</b> מתוך ${list.length} · <b>${escapeHtml(range)}</b>`;
  $('bPrevChunk').disabled = cur.chunkIndex === 0;
  $('bNextChunk').disabled = cur.chunkIndex === list.length - 1;
}

function renderText() {
  const section = currentSection();
  const nikud = !!store.settings.showNikud;
  const flat = flatWords(section);
  const { wordChunk } = chunksFor(section, store.settings.size);
  const el = $('txt');
  el.className = 'txt' + (nikud ? ' nikud' : '');
  const parts = [];
  let lastVerseIdx = -1;
  for (let i = 0; i < flat.length; i++) {
    const w = flat[i];
    if (w.vi !== lastVerseIdx) {
      if (lastVerseIdx !== -1) {
        const ended = flat[i - 1].verseBrk;
        if (ended === 'P') parts.push('<span class="brk-p"></span>');
        else if (ended === 'S') parts.push('<span class="brk-s"></span>');
      }
      if (nikud) parts.push(`<span class="vref">${escapeHtml(hebRef(w.verseRef))}</span> `);
      lastVerseIdx = w.vi;
    }
    const inChunk = wordChunk[i] === cur.chunkIndex;
    const cls = ['w', inChunk ? 'active-chunk' : 'out'];
    const label = nikud ? w.n : w.d;
    parts.push(`<span class="${cls.join(' ')}" data-i="${i}">${escapeHtml(label)}</span>`);
    const nextSameVerse = flat[i + 1] && flat[i + 1].vi === w.vi;
    const joined = nextSameVerse && flat[i + 1].u === w.u;
    // the maqaf is part of n; a Torah scroll has none, just a space between words
    if (!(joined && nikud)) parts.push(' ');
  }
  el.innerHTML = parts.join('');
  setWordFocus(el.querySelector('.active-chunk'), false);
  applyLastCheckHighlights();
}

function applyLastCheckHighlights() {
  if (!cur.lastCheck) return;
  const section = currentSection();
  const { list } = chunksFor(section, store.settings.size);
  if (cur.lastCheck.chunkKey !== chunkKey()) return;
  cur.lastCheck.results.forEach((r, i) => {
    const flatIdx = list[cur.chunkIndex].w0 + i;
    const node = $('txt').querySelector(`.w[data-i="${flatIdx}"]`);
    // the sound check only knows where something seems wrong, so only that is shown
    if (node && !(cur.lastCheck.pcm && r.status === 'ok')) node.classList.add(cur.lastCheck.pcm && r.status === 'wrong' ? 'listen' : r.status);
  });
}

function wordSpans() { return $('txt').querySelectorAll('.w'); }

function clearPlayheadHighlight() {
  for (const el of wordSpans()) el.classList.remove('now');
}

// ---------- CSS-visible verse ref label (added once, lazily, keeps styles.css untouched-by-JS rule simple) ----------
(function injectVrefStyleOnce() {
  const style = document.createElement('style');
  style.textContent = '.vref{color:var(--mute);font-size:.5em;vertical-align:.5em;font-family:var(--ui);margin-inline-end:.15em;user-select:none}';
  document.head.appendChild(style);
})();

// ---------- word tapping ----------

// Keyboard: one tab stop for the whole text, arrows move between words.
function setWordFocus(node, focus = true) {
  if (!node) return;
  for (const old of $('txt').querySelectorAll('.w[tabindex]')) old.removeAttribute('tabindex');
  node.tabIndex = 0;
  if (focus) { node.focus({ preventScroll: true }); scrollBoxTo(node); }
}

$('txt').addEventListener('keydown', (e) => {
  const el = e.target.closest('.w');
  if (!el) return;
  const step = { ArrowLeft: 1, ArrowRight: -1 }[e.key]; // Hebrew runs right to left
  if (step) {
    e.preventDefault();
    setWordFocus($('txt').querySelector(`.w[data-i="${Number(el.dataset.i) + step}"]`));
  } else if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    const i = el.dataset.i;
    el.click();
    setWordFocus($('txt').querySelector(`.w[data-i="${i}"]`));
  }
});

$('txt').addEventListener('click', (e) => {
  const el = e.target.closest('.w');
  if (!el) return;
  const i = Number(el.dataset.i);
  const section = currentSection();
  const flat = flatWords(section);
  const w = flat[i];
  if (!w) return;
  if (el.classList.contains('out')) {
    goToChunk(chunkIndexAt(i));
    return;
  }
  if (cur.attemptKind) return; // don't play over a reading in progress
  if (soundOf(i)) { showWord(i); playMaqafGroup(section, flat, w).then((r) => { if (r === 'done') playMine(i); }); return; }
  playMaqafGroup(section, flat, w);
});

function playMaqafGroup(section, flat, w) {
  if (!w.t) { toast('עדיין אין נתוני זמן למילה הזאת.'); return Promise.resolve(); }
  const group = flat.filter((x) => x.vi === w.vi && x.u === w.u);
  const t0 = Math.min(...group.map((x) => x.t[0]));
  const t1 = Math.max(...group.map((x) => x.t[1]));
  stopMine();
  return ensurePlayer().then((p) => {
    if (!p) return;
    p.stop();
    return Promise.resolve().then(() => {
    clearPlayheadHighlight();
    for (const g of group) {
      const node = $('txt').querySelector(`.w[data-i="${flatWords(section).indexOf(g)}"]`);
      if (node) node.classList.add('now');
    }
    return p.playRange(t0, t1, { rate: store.settings.speed }).then((r) => {
      if (r.status === 'stopped') return r.status;
      clearPlayheadHighlight();
      if (!cur.lastCheck?.pcm) setStatus('', '');
      if (r.message) setStatus(r.message, 'warn');
      return r.status;
    });
    });
  });
}

// ---------- player wiring ----------

const recordingLoaded = loadRecording()
  .then((blob) => { if (blob) { recordingUrl = URL.createObjectURL(blob); reference = openReference(blob); } })
  .catch(() => {}); // no storage in this browser: YouTube is used

function ensurePlayer() { return recordingLoaded.then(openPlayer); }

function openPlayer() {
  if (player) return player.ready.then(() => player).catch(() => null);
  if (!DATA || !DATA.video) return Promise.resolve(null);
  $('playerWrap').hidden = false;
  $('ytHolder').hidden = !!recordingUrl;
  $('creditFile').hidden = !recordingUrl;
  $('bUseFile').hidden = !!recordingUrl;
  if (recordingUrl) {
    $('ytHolder').replaceChildren();
    player = createFilePlayer(recordingUrl);
    return player.ready.then(() => player).catch(() => {
      player = null;
      setStatus('הקובץ ששמור במכשיר לא נפתח. אפשר לבחור אותו שוב בהגדרות.', 'err');
      return null;
    });
  }
  const mount = document.createElement('div'); // the API replaces this element
  $('ytHolder').replaceChildren(mount);
  player = createPlayer(mount, DATA.video);
  return player.ready.then(() => player).catch(() => {
    player = null; // let the next tap try again
    setStatus('נגן YouTube לא נטען. כדאי לבדוק את החיבור לאינטרנט, ושהמכשיר לא חוסם את YouTube.', 'err');
    return null;
  });
}

// The word times fit one recording only, so another file is refused.
const RECORDING_SECONDS = 1324.5;

async function chooseRecording(file) {
  if (!file) return;
  toast('פותח את הקובץ…', 20000);
  let blob, url;
  try {
    blob = await toBlob(file);
    url = URL.createObjectURL(blob);
    const probe = createFilePlayer(url);
    await probe.ready;
    if (Math.abs(probe.duration() - RECORDING_SECONDS) > 2) {
      URL.revokeObjectURL(url);
      toast('זאת לא ההקלטה המתאימה: האורך שלה שונה, והמילים לא יודגשו בזמן.', 6000);
      return;
    }
  } catch {
    if (url) URL.revokeObjectURL(url);
    toast('הדפדפן לא הצליח לפתוח את הקובץ הזה כהקלטה.', 5000);
    return;
  }
  await recordingLoaded;
  useRecording(url, blob);
  try { await saveRecording(blob); toast('ההקלטה נשמרה במכשיר הזה.'); }
  catch { toast('ההקלטה תנוגן עכשיו, אבל לא היה אפשר לשמור אותה במכשיר.', 6000); }
}

function useRecording(url, blob) {
  stopActivity();
  player = null;
  if (recordingUrl) URL.revokeObjectURL(recordingUrl);
  recordingUrl = url;
  reference = blob ? openReference(blob) : null;
  if (view === 'settings') renderSettings();
  if (view === 'practice') renderPractice();
}

for (const id of ['bUseFile', 'sChooseFile']) $(id).onclick = () => $('recFile').click();
$('recFile').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; chooseRecording(f); };
$('sRemoveFile').onclick = async () => {
  try { await removeRecording(); } catch { toast('המחיקה לא הצליחה. אפשר לנסות שוב.'); return; }
  useRecording(null);
  toast('ההקלטה הוסרה מהמכשיר. מעכשיו מנגנים מ-YouTube.');
};

function setStatus(text, type) {
  const el = $('playerStatus');
  el.textContent = text;
  el.className = 'status' + (type ? ' ' + type : '');
  el.hidden = !text;
}

function highlightByTime(section, c, time) {
  const flat = flatWords(section);
  let found = -1;
  for (let i = c.w0; i < c.w1; i++) {
    const t = flat[i].t;
    if (t && time >= t[0] && time < t[1]) { found = i; break; }
  }
  const node = found >= 0 ? $('txt').querySelector(`.w[data-i="${found}"]`) : null;
  if (node && node.classList.contains('now')) return;
  clearPlayheadHighlight();
  if (node) { node.classList.add('now'); scrollBoxTo(node); }
}

function scrollBehavior() {
  return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
}

function playCurrentChunk() {
  const section = currentSection();
  const { list } = chunksFor(section, store.settings.size);
  const c = list[cur.chunkIndex];
  const flat = flatWords(section);
  const w0t = flat[c.w0].t, w1t = flat[c.w1 - 1].t;
  if (!w0t || !w1t) {
    setStatus('עדיין אין נתוני זמן לקטע הזה — ייתכן שקובץ הנתונים עדיין בהכנה.', 'warn');
    return Promise.resolve();
  }
  cur.busy = true;
  setButtonsBusy(true);
  $('bListen').innerHTML = ICON_STOP + 'עצור';
  setStatus('משמיע…', '');
  return ensurePlayer().then((p) => {
    if (!p || !cur.busy) { cur.busy = false; setButtonsBusy(false); return; }
    return p.playRange(w0t[0], w1t[1], {
      rate: store.settings.speed,
      onTime: (t, info) => {
        if (info && info.stalled) setStatus(info.message, 'warn');
        else {
          setStatus('משמיע…', '');
          highlightByTime(section, c, t);
        }
      },
    }).then((result) => {
      clearPlayheadHighlight();
      cur.busy = false;
      setButtonsBusy(false);
      if (result.status === 'done') {
        addPracticeSeconds(w1t[1] - w0t[0]);
        if (store.settings.mode === 'together') {
          countAttempt();
          setStatus('יפה! איך היה לקרוא יחד?', '');
          showRateRow();
          return;
        }
        setStatus('עכשיו תורך: לחץ „עכשיו אני”.', '');
        if (store.settings.mode === 'listen' && store.settings.autoStart) {
          const key = chunkKey();
          setTimeout(() => { if (view === 'practice' && key === chunkKey()) startCheck(); }, 400);
        }
      } else if (result.status === 'paused') {
        setStatus(result.message, 'warn');
      } else if (result.status === 'offline') {
        setStatus(result.message || 'אין חיבור לאינטרנט כרגע.', 'err');
      } else if (result.status === 'error') {
        setStatus(result.message || 'שגיאה בנגן.', 'err');
      }
    });
  });
}

// While the reader is playing, the listen button is the stop button.
function setButtonsBusy(busy) {
  updateListenAvailability(false);
  if (busy) $('bListen').disabled = !cur.busy;
  else $('bListen').innerHTML = listenLabel();
  $('bCheck').disabled = busy;
  $('bRecordMe').disabled = busy;
}

$('bListen').onclick = () => { audioContext(); if (cur.busy) stopActivity(); else playCurrentChunk(); };
$('bPrevChunk').onclick = () => goToChunk(cur.chunkIndex - 1);
$('bNextChunk').onclick = () => goToChunk(cur.chunkIndex + 1);
$('bWeakest').onclick = () => goToChunk(weakestChunk(currentSection(), store.settings.size));

$('bModeStam').onclick = () => { store.settings.showNikud = false; saveStore(); renderText(); $('bModeStam').setAttribute('aria-pressed', 'true'); $('bModeNikud').setAttribute('aria-pressed', 'false'); };
$('bModeNikud').onclick = () => { store.settings.showNikud = true; saveStore(); renderText(); $('bModeStam').setAttribute('aria-pressed', 'false'); $('bModeNikud').setAttribute('aria-pressed', 'true'); };

for (const b of document.querySelectorAll('#modesRow [data-mode]')) {
  b.onclick = () => { store.settings.mode = b.dataset.mode; goToChunk(cur.chunkIndex); };
}
for (const b of document.querySelectorAll('#sizeRow [data-size]')) {
  b.onclick = () => setSize(b.dataset.size);
}

function showSpeed() {
  const s = store.settings.speed;
  $('speed').step = recordingUrl ? 0.05 : 0.25; // YouTube only knows quarters
  $('speed').value = s;
  const shown = Number($('speed').value);
  const label = `${shown}×`;
  $('speed').setAttribute('aria-valuetext', label);
  $('speedVal').textContent = label;
  $('bSpeedReset').hidden = shown === 1;
}
function setSpeed(value) {
  store.settings.speed = num(value, 0.5, 2, 1);
  saveStore();
  showSpeed();
  player?.setRate(store.settings.speed); // also while it is playing
}
$('speed').oninput = (e) => setSpeed(Number(e.target.value));
$('bSpeedReset').onclick = () => setSpeed(1);

// ---------- checking: speech recognition, with recording fallback ----------

function getSpeechRecognitionCtor() {
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

function startCheck() {
  if (cur.busy) return;
  if (store.settings.speechCheck && canCheckSound()) {
    startSoundCheck();
  } else if (store.settings.speechCheck && getSpeechRecognitionCtor()) {
    startSpeechCheck();
  } else {
    startRecording('record-only-check');
  }
}

$('bCheck').onclick = () => {
  audioContext();
  if (cur.attemptKind === 'sound') { stopSoundCheck(); return; }
  if (cur.attemptKind === 'speech') { stopSpeechCheck(); return; }
  if (cur.attemptKind === 'record' && mediaRecorder) { stopRecording(); return; }
  startCheck();
};

const CHECK_LABEL = $('bCheck').innerHTML;
const SILENCE_MS = 5000;     // chanted words can be long, so be patient
const GUESSES = 4;           // versions of each phrase to ask the recogniser for
const LAST_WORDS_MS = 2500;  // how long to wait for the final words after stopping

let speechDone = [];         // tokens from finished recognition sessions
let speechLive = [];         // tokens from the current one (including interim)
let speechStopping = false;
let speechGuesses = [];      // every other version the recogniser offered along the way
let speechStartedAt = 0;
let speechSilenceTimer = null;
let speechMaxTimer = null;
let speechEndTimer = null;

const speechTokens = () => [...speechDone, ...speechLive];

// Words of one session. Some phones repeat the whole sentence so far in
// every result, so a result that extends the previous one replaces it.
function sessionTokens(results, guess = 0) {
  const parts = [];
  for (const r of results) {
    const t = (r[guess] || r[0]).transcript.trim().replace(/\s+/g, ' ');
    if (!t) continue;
    if (parts.length && t.startsWith(parts[parts.length - 1])) parts[parts.length - 1] = t;
    else parts.push(t);
  }
  return parts.join(' ').split(' ').filter(Boolean);
}

// Keep a version for the check. One that only continues the previous adds to it.
function keepGuess(tokens, guess) {
  const text = tokens.join(' ');
  const last = speechGuesses.findLastIndex((g) => g.guess === guess);
  if (last >= 0 && text.startsWith(speechGuesses[last].text)) speechGuesses[last].text = text;
  else if (text) speechGuesses.push({ guess, text });
}

function chunkSeconds() {
  const c = chunksFor(currentSection(), store.settings.size).list[cur.chunkIndex];
  const flat = flatWords(currentSection());
  return flat[c.w1 - 1].t[1] - flat[c.w0].t[0];
}

function startSpeechCheck() {
  const Ctor = getSpeechRecognitionCtor();
  teardownResultUI();
  cur.attemptKind = 'speech';
  speechDone = []; speechLive = []; speechGuesses = []; speechStopping = false;
  speechStartedAt = Date.now();
  setButtonsBusy(true);
  $('bCheck').disabled = false;
  $('bCheck').innerHTML = ICON_STOP + 'סיימתי';
  setStatus('מקשיב… אפשר להתחיל לקרוא.', '');

  const rec = recognition = new Ctor();
  rec.lang = 'he-IL';
  rec.continuous = true;
  rec.interimResults = true;
  rec.maxAlternatives = GUESSES;
  rec.onresult = (e) => {
    if (rec !== recognition) return;
    speechLive = sessionTokens(e.results);
    for (let g = 0; g < GUESSES; g++) keepGuess([...speechDone, ...sessionTokens(e.results, g)], g);
    armSilenceTimer();
  };
  rec.onerror = (e) => {
    if (rec !== recognition) return;
    if (e.error === 'no-speech' || e.error === 'aborted') return; // onend restarts it
    finishSpeechCheck(e.error);
  };
  rec.onend = () => {
    if (rec !== recognition) return;
    speechDone.push(...speechLive); speechLive = [];
    if (speechStopping) { finishSpeechCheck(); return; }
    // browsers end a session after a pause; keep going until he is done
    setTimeout(() => {
      if (rec !== recognition || speechStopping) return;
      try { rec.start(); } catch { finishSpeechCheck(); }
    }, 150);
  };
  clearTimeout(speechMaxTimer);
  speechMaxTimer = setTimeout(stopSpeechCheck, (chunkSeconds() * 2.5 + 20) * 1000);
  try { rec.start(); } catch { finishSpeechCheck('start-failed'); }
}

function armSilenceTimer() {
  clearTimeout(speechSilenceTimer);
  speechSilenceTimer = setTimeout(() => { if (speechTokens().length) stopSpeechCheck(); }, SILENCE_MS);
}

// Stop listening, then wait for the recogniser to hand over the last words.
function stopSpeechCheck() {
  if (!recognition || speechStopping) return;
  speechStopping = true;
  $('bCheck').disabled = true;
  setStatus('בודק…', '');
  speechEndTimer = setTimeout(() => finishSpeechCheck(), LAST_WORDS_MS);
  try { recognition.stop(); } catch { finishSpeechCheck(); }
}

function resetSpeechUi() {
  recognition = null;
  for (const t of [speechSilenceTimer, speechMaxTimer, speechEndTimer]) clearTimeout(t);
  if (cur.attemptKind === 'speech') cur.attemptKind = null;
  $('bCheck').innerHTML = CHECK_LABEL;
  setButtonsBusy(false);
}

function finishSpeechCheck(error) {
  if (!recognition) return;
  const tokens = speechTokens();
  resetSpeechUi();
  if (error === 'not-allowed') { setStatus('אין גישה למיקרופון. צריך לאשר אותה בדפדפן ולנסות שוב.', 'err'); return; }
  if (error && !tokens.length) { // service missing or unreachable: he can still practise
    setStatus('הבדיקה האוטומטית לא זמינה כרגע. אפשר ללחוץ „הקלט אותי” ולהעריך לבד.', 'warn');
    return;
  }
  if (!tokens.length) { setStatus('לא נקלטו מילים. אפשר לנסות שוב, קרוב יותר לטלפון.', 'warn'); return; }
  addPracticeSeconds(Math.min((Date.now() - speechStartedAt) / 1000, chunkSeconds() * 3));
  applySpeechResult(tokens);
}

// ---------- checking by sound, against the reader's own recording ----------
// Used when the recording is on this device. His voice is lined up with the
// reader's (compare.js) and never leaves the phone.

const QUIET_MS = 4000;       // stop by itself after this much silence
const canCheckSound = () => !!(reference && window.Worker && window.MediaRecorder && navigator.mediaDevices?.getUserMedia);
let sound = null;            // the check in progress: {stream, recorder, timer}
let mine = null;             // his voice, while one word of it is played back
let worker = null, workerJobs = 0;

function compareInWorker(ref, me, words) {
  worker ||= new Worker('check-worker.js', { type: 'module' });
  const id = ++workerJobs;
  return new Promise((resolve, reject) => {
    const done = (fn, x) => { worker.removeEventListener('message', onMessage); worker.removeEventListener('error', onError); fn(x); };
    const onMessage = (e) => { if (e.data.id === id) done(resolve, e.data.result); };
    const onError = () => { const w = worker; done(reject, new Error('worker')); w.terminate(); worker = null; };
    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);
    worker.postMessage({ id, ref, me, words });
  });
}

async function startSoundCheck() {
  teardownResultUI();
  if (cur.lastCheck) { cur.lastCheck = null; renderText(); }
  const key = chunkKey(), ctx = audioContext(), job = sound = {};
  cur.attemptKind = 'sound';
  setButtonsBusy(true);
  let stream;
  try {
    // phones' own clean-up is made for phone calls and eats parts of a chant
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true } });
  } catch (e) {
    if (sound !== job) return;
    endSound();
    setStatus(e.name === 'NotFoundError' ? 'לא נמצא מיקרופון במכשיר.' : 'אין גישה למיקרופון. צריך לאשר אותה בדפדפן ולנסות שוב.', 'err');
    return;
  }
  if (sound !== job) { stream.getTracks().forEach((t) => t.stop()); return; }
  job.stream = stream;
  const parts = [], startedAt = Date.now(), limit = (chunkSeconds() * 2.5 + 15) * 1000;
  try {
    job.recorder = new MediaRecorder(stream);
  } catch {
    endSound();
    setStatus('הדפדפן הזה לא מצליח להקליט.', 'err');
    return;
  }
  job.recorder.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
  job.recorder.onstop = () => { if (sound === job) finishSoundCheck(job, key, new Blob(parts, { type: job.recorder.mimeType }), startedAt); };
  job.recorder.start();
  $('bCheck').disabled = false;
  $('bCheck').innerHTML = ICON_STOP + 'סיימתי';
  setStatus('מקשיב… קרא את הקטע, ובסוף לחץ „סיימתי”.', '');

  const meter = ctx.createAnalyser(), buf = new Float32Array(1024);
  meter.fftSize = 1024;
  job.source = ctx.createMediaStreamSource(stream);
  job.source.connect(meter);
  let floor = 1, peak = 0, lastLoud = 0;
  const watch = () => {
    if (sound !== job) return;
    meter.getFloatTimeDomainData(buf);
    const level = Math.sqrt(buf.reduce((s, v) => s + v * v, 0) / buf.length), now = Date.now();
    if (level > 0) floor = Math.min(floor * 1.002, level);
    peak = Math.max(peak * 0.999, level);
    if (level > 0.004 && level > floor * 3 && level > peak * 0.08) lastLoud = now;
    if ((lastLoud && now - lastLoud > QUIET_MS && now - startedAt > 3000) || now - startedAt > limit) { stopSoundCheck(); return; }
    job.timer = setTimeout(watch, 60);
  };
  watch();
}

function stopSoundCheck() {
  if (!sound?.recorder || sound.recorder.state === 'inactive') return;
  clearTimeout(sound.timer);
  $('bCheck').disabled = true;
  setStatus('בודק…', '');
  sound.recorder.stop();
}

function releaseMic(job) {
  clearTimeout(job?.timer);
  job?.source?.disconnect();
  job?.stream?.getTracks().forEach((t) => t.stop());
}

function endSound() {
  releaseMic(sound);
  sound = null;
  if (cur.attemptKind === 'sound') cur.attemptKind = null;
  $('bCheck').innerHTML = CHECK_LABEL;
  setButtonsBusy(false);
}

async function finishSoundCheck(job, key, blob, startedAt) {
  releaseMic(job);
  const section = currentSection(), flat = flatWords(section);
  const c = chunksFor(section, store.settings.size).list[cur.chunkIndex];
  const from = Math.max(0, flat[c.w0].t[0] - 0.1), to = flat[c.w1 - 1].t[1] + 0.1;
  const words = flat.slice(c.w0, c.w1).map((w) => ({ t0: w.t[0] - from, t1: w.t[1] - from }));
  let pcm, analysis;
  try {
    pcm = await decode(await blob.arrayBuffer());
    analysis = await compareInWorker(await reference(from, to), pcm, words);
  } catch { analysis = { error: 'failed' }; }
  if (sound !== job) return; // he moved on meanwhile
  endSound();
  if (view !== 'practice' || key !== chunkKey()) return;
  if (analysis.error) {
    setStatus(analysis.error === 'silence' ? 'לא שמעתי קריאה. אפשר לנסות שוב, קרוב יותר לטלפון.' : 'משהו השתבש בבדיקה. אפשר לנסות שוב.', 'warn');
    return;
  }
  addPracticeSeconds(Math.min((Date.now() - startedAt) / 1000, chunkSeconds() * 3));
  const verdict = judge(analysis, store.settings.tolerance);
  logCheck(section, c, analysis, verdict);
  const results = verdict.words.map((status) => ({ status: verdict.match ? status : 'ok' }));
  cur.lastCheck = { chunkKey: key, results, pcm, times: analysis.words.map((w) => (w.unread ? null : w.t)) };
  cur.attemptedKeys.add(key);
  countAttempt();
  renderText();
  scrollChunkIntoView();
  if (verdict.match) updateVerseMastery(section, c, results);
  showSoundResult(verdict.match);
  cur.recordedBlobUrl = URL.createObjectURL(blob);
  $('meAudio').src = cur.recordedBlobUrl;
  $('meAudio').hidden = false;
  showRateRow();
  updateListenAvailability(false);
}

function showSoundResult(match) {
  const count = (s) => cur.lastCheck.results.filter((r) => r.status === s).length;
  const odd = count('wrong'), gone = count('missing');
  const say = (n, one, many) => (n === 1 ? one : `${n} ${many}`);
  const msg = !match
    ? 'הקריאה נשמעת שונה מדי מהקורא, אז לא סימנתי מילים. אם זה הקטע הנכון, אפשר להשוות בהאזנה.'
    : !odd && !gone ? 'יופי! לא מצאתי טעות ברורה.'
      : [odd && say(odd, 'מילה אחת שכדאי להקשיב לה שוב', 'מילים שכדאי להקשיב להן שוב'), gone && say(gone, 'מילה אחת שלא שמעתי', 'מילים שלא שמעתי')].filter(Boolean).join(', ') + '.';
  $('result').hidden = false;
  $('resultPct').textContent = '';
  $('resultMsg').textContent = msg + ' לחיצה על מילה משמיעה את הקורא ואחריו אותך.';
  $('legend').hidden = true;
  setStatus(msg, match ? '' : 'warn');
}

// ---------- one word: the reader, then him ----------

function soundOf(i) {
  const c = currentSection() && chunksFor(currentSection(), store.settings.size).list[cur.chunkIndex];
  const k = cur.lastCheck?.pcm && cur.lastCheck.chunkKey === chunkKey() ? i - c.w0 : -1;
  return k >= 0 && k < cur.lastCheck.results.length ? { k, t: cur.lastCheck.times[k], status: cur.lastCheck.results[k].status } : null;
}

function stopMine() { try { mine?.stop(); } catch {} mine = null; }

function playMine(i) {
  const at = soundOf(i);
  if (!at) return;
  if (!at.t || at.t[1] - at.t[0] < 0.05) { toast('לא שמעתי אותך קורא את המילה הזאת.'); return; }
  stopMine();
  if (player) player.stop();
  const ctx = audioContext(), pcm = cur.lastCheck.pcm;
  const part = pcm.slice(Math.max(0, Math.round((at.t[0] - 0.1) * RATE)), Math.round((at.t[1] + 0.1) * RATE));
  const buffer = ctx.createBuffer(1, part.length, RATE);
  buffer.getChannelData(0).set(part);
  mine = ctx.createBufferSource();
  mine.buffer = buffer; mine.connect(ctx.destination); mine.start();
}

function showWord(i) {
  const at = soundOf(i), flat = flatWords(currentSection());
  $('wordPanel').hidden = false;
  $('wordName').textContent = flat[i].n;
  $('bWordReader').onclick = () => playMaqafGroup(currentSection(), flat, flat[i]);
  $('bWordMe').onclick = () => playMine(i);
  $('bWordOk').hidden = at.status === 'ok';
  $('bWordOk').onclick = () => {
    // his ear (or a parent's) decides, not the computer
    cur.lastCheck.results[at.k].status = 'ok';
    const range = currentSection()._verseRanges[flat[i].vi], p = sectionProgress(cur.sectionId).verses[flat[i].verseRef];
    if (p) { p.m = Math.min(1, p.m + 0.5 / (range[1] - range[0])); saveStore(); }
    renderText();
    showSoundResult(true);
    $('bWordOk').hidden = true;
  };
}

// Numbers only, no sound: lets a parent report how the check behaves.
const LOG_KEY = 'tetzaveh.checks';
function logCheck(section, c, a, verdict) {
  try {
    const log = JSON.parse(localStorage.getItem(LOG_KEY) || '[]');
    const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);
    log.push({
      from: section.verses[c.v0].ref, to: section.verses[c.v1 - 1].ref, sens: store.settings.tolerance,
      warp: a.warp, rate: r2(a.rate), read: r2(a.read), usual: r2(verdict.usual), match: verdict.match,
      words: a.words.map((w, i) => [r2(w.score), r2(w.stretch), verdict.words[i][0]]),
    });
    localStorage.setItem(LOG_KEY, JSON.stringify(log.slice(-15)));
  } catch { /* only a diagnostic */ }
}
$('sCopyLog').onclick = async () => {
  const log = localStorage.getItem(LOG_KEY);
  if (!log) { toast('עוד אין בדיקות להעתיק.'); return; }
  try { await navigator.clipboard.writeText(log); toast('הועתק. אפשר להדביק בהודעה.'); }
  catch { toast('הדפדפן לא אפשר להעתיק.'); }
};

function countAttempt() {
  store.stats.attempts = (store.stats.attempts || 0) + 1;
  saveStore();
}

function applySpeechResult(tokens) {
  const section = currentSection();
  const { list } = chunksFor(section, store.settings.size);
  const c = list[cur.chunkIndex];
  const flat = flatWords(section);
  const expected = flat.slice(c.w0, c.w1).map((w) => w.d);
  const guesses = speechGuesses.map((g) => g.text.split(' '));
  const results = matchHypotheses(expected, [tokens, ...guesses], { tolerance: store.settings.tolerance });
  const pct = scorePercent(results);
  const unsure = results.filter((r) => r.status === 'unsure').length;
  cur.lastCheck = { chunkKey: chunkKey(), results };
  cur.attemptedKeys.add(chunkKey());
  renderText();
  const praise = unsure && pct === 100 ? 'כל המילים שנקלטו נקראו נכון.' : matchMessage(pct);
  showResult(pct, praise + (unsure ? ` ${unsure === 1 ? 'מילה אחת לא נקלטה' : `${unsure} מילים לא נקלטו`} בבירור, וזה לא נחשב טעות.` : ''));
  $('legend').hidden = false;
  countAttempt();
  scrollChunkIntoView();
  updateVerseMastery(section, c, results);
  showRateRow();
  updateListenAvailability(false);
  setStatus(`${pct}% · ${praise}`, '');
}

function showResult(pct, msg) {
  $('result').hidden = false;
  $('resultPct').textContent = `${pct}%`;
  $('resultMsg').textContent = msg;
  $('meAudio').hidden = true;
}

function teardownResultUI() {
  stopMine();
  $('wordPanel').hidden = true;
  $('result').hidden = true;
  $('rateRow').hidden = true;
  $('legend').hidden = true;
  if (cur.recordedBlobUrl) { URL.revokeObjectURL(cur.recordedBlobUrl); cur.recordedBlobUrl = null; }
}

function showRateRow() {
  $('rateRow').hidden = false;
}

for (const b of document.querySelectorAll('#rateRow [data-rate]')) {
  b.onclick = () => {
    const map = { good: 1, mid: 0.65, low: 0.25 };
    const section = currentSection();
    const { list } = chunksFor(section, store.settings.size);
    updateMastery(section, list[cur.chunkIndex], map[b.dataset.rate], 0.5);
    $('rateRow').hidden = true;
    toast('נשמר.');
    maybeAdaptSize(b.dataset.rate);
  };
}

// After a check, each verse is scored by its own words.
function updateVerseMastery(section, chunk, results) {
  for (let vi = chunk.v0; vi < chunk.v1; vi++) {
    const [a, b] = section._verseRanges[vi];
    const part = results.slice(a - chunk.w0, b - chunk.w0);
    updateMastery(section, { v0: vi, v1: vi + 1 }, scorePercent(part) / 100, 0.5);
  }
}

function updateMastery(section, chunk, score, weight) {
  const p = sectionProgress(section.id);
  for (let vi = chunk.v0; vi < chunk.v1; vi++) {
    const ref = section.verses[vi].ref;
    const prev = p.verses[ref]?.m ?? 0;
    p.verses[ref] = { m: prev * (1 - weight) + score * weight, updated: Date.now() };
  }
  saveStore();
}

let adaptStreak = 0;
function maybeAdaptSize(rate) {
  if (!store.settings.adaptive || store.settings.size === 'all') return;
  const idx = SIZE_VALUES.indexOf(store.settings.size);
  if (rate === 'good') {
    adaptStreak++;
    if (adaptStreak >= 2 && idx < 3) {
      adaptStreak = 0;
      setSize(SIZE_VALUES[idx + 1]);
      toast('הקטע מתארך — יופי של התקדמות!');
    }
  } else if (rate === 'low') {
    adaptStreak = 0;
    if (idx > 0) {
      setSize(SIZE_VALUES[idx - 1]);
    }
  } else {
    adaptStreak = 0;
  }
}

// ---------- recording ("הקלט אותי" and the SR fallback) ----------

const RECORD_LABEL = $('bRecordMe').innerHTML;

$('bRecordMe').onclick = () => {
  if (cur.attemptKind === 'record' && mediaRecorder) { stopRecording(); return; }
  startRecording('record-me');
};

function startRecording(kind) {
  if (cur.attemptKind || cur.busy) return; // never run alongside speech recognition
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast('הקלטה לא נתמכת בדפדפן הזה.');
    return;
  }
  teardownResultUI();
  const key = chunkKey();
  navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => {
    if (view !== 'practice' || key !== chunkKey() || cur.attemptKind || cur.busy) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    micStream = stream;
    cur.attemptKind = 'record';
    const chunks = [];
    const startedAt = Date.now();
    try {
      mediaRecorder = new MediaRecorder(stream);
    } catch {
      toast('לא ניתן להקליט בדפדפן הזה.');
      stream.getTracks().forEach((t) => t.stop());
      cur.attemptKind = null;
      return;
    }
    setButtonsBusy(true);
    $('bRecordMe').disabled = false;
    $('bRecordMe').innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2"/></svg> סיימתי';
    $('bCheck').disabled = true;
    setStatus(kind === 'record-me' ? 'מקליט… לוחצים „סיימתי” כשסיימת.' : 'אין זיהוי דיבור זמין — מקליטים כדי להעריך בעצמך. לוחצים „סיימתי” כשסיימת.', '');
    mediaRecorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    mediaRecorder.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      micStream = null;
      mediaRecorder = null;
      cur.attemptKind = null;
      $('bRecordMe').innerHTML = RECORD_LABEL;
      setButtonsBusy(false);
      if (cur.discardRecording) { cur.discardRecording = false; return; }
      countAttempt();
      addPracticeSeconds(Math.min((Date.now() - startedAt) / 1000, chunkSeconds() * 3));
      const blob = new Blob(chunks, { type: chunks[0]?.type || 'audio/webm' });
      cur.recordedBlobUrl = URL.createObjectURL(blob);
      $('meAudio').src = cur.recordedBlobUrl;
      $('meAudio').hidden = false;
      $('result').hidden = false;
      $('resultPct').textContent = '';
      $('resultMsg').textContent = 'אפשר להשוות בין ההקלטה שלך לקריאה של הקורא, ואז להעריך את עצמך.';
      cur.attemptedKeys.add(chunkKey());
      updateListenAvailability(false);
      setStatus('', '');
      showRateRow();
    };
    mediaRecorder.start();
  }).catch(() => {
    toast('לא ניתנה הרשאה למיקרופון.');
  });
}

function stopRecording() {
  try { mediaRecorder && mediaRecorder.state !== 'inactive' && mediaRecorder.stop(); } catch {}
}

// Stop whatever is running (playing, checking, recording) without a result.
function stopActivity() {
  if (player) player.stop();
  stopMine();
  if (sound) { const job = sound; endSound(); try { job.recorder?.stop(); } catch {} } // no longer current, so its result is dropped
  cur.busy = false;
  clearPlayheadHighlight();
  if (recognition) {
    const rec = recognition;
    resetSpeechUi(); // clears `recognition`, so late events are ignored
    try { rec.abort(); } catch {}
  }
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    cur.discardRecording = true;
    try { mediaRecorder.stop(); } catch {}
  }
  setButtonsBusy(false);
  setStatus('', '');
}

// ---------- progress view ----------

function renderProgress() {
  const totalSec = Object.values(store.days).reduce((a, d) => a + (d?.sec || 0), 0);
  const minutes = Math.round(totalSec / 60);
  const attempts = store.stats.attempts || 0;
  let streak = 0;
  for (let i = 0; ; i++) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if ((store.days[k]?.sec || 0) > 0) streak++;
    else if (i === 0) continue; // today may legitimately have no activity yet
    else break;
  }
  $('stats').innerHTML = `
    <div class="stat"><b>${minutes}</b><span>דקות תרגול</span></div>
    <div class="stat"><b>${streak}</b><span>ימים ברצף</span></div>
    <div class="stat"><b>${attempts}</b><span>ניסיונות</span></div>`;

  const daysEl = $('days'), labelsEl = $('dayLabels');
  daysEl.innerHTML = ''; labelsEl.innerHTML = '';
  const vals = [];
  const dow = ['א', 'ב', 'ג', 'ד', 'ה', 'ו', 'ש'];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(); d.setDate(d.getDate() - i);
    const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    vals.push({ min: (store.days[k]?.sec || 0) / 60, dow: dow[d.getDay()] });
  }
  const max = Math.max(5, ...vals.map((v) => v.min));
  for (const v of vals) {
    const bar = document.createElement('div');
    if (v.min <= 0) bar.className = 'zero';
    bar.style.height = `${Math.max(2, (v.min / max) * 88)}px`;
    bar.title = `${Math.round(v.min)} דקות`;
    daysEl.appendChild(bar);
    const lab = document.createElement('span');
    lab.textContent = v.dow;
    labelsEl.appendChild(lab);
  }

  const wrap = $('sectionProgress');
  wrap.innerHTML = '';
  if (!DATA) { wrap.textContent = 'אין עדיין נתוני פרשה.'; return; }
  for (const s of DATA.sections) {
    const p = sectionProgress(s.id);
    const box = document.createElement('div');
    box.className = 'secprog';
    const cellsHtml = s.verses.map((v) => {
      const m = p.verses[v.ref]?.m;
      const cls = m == null ? 'cell-0' : m >= 0.75 ? 'cell-3' : m >= 0.4 ? 'cell-2' : 'cell-1';
      const word = { 'cell-0': 'עוד לא תורגל', 'cell-1': 'צריך תרגול', 'cell-2': 'כמעט', 'cell-3': 'שולט' }[cls];
      const label = `${escapeHtml(hebRef(v.ref))}: ${word}`;
      return `<i class="${cls}" role="img" aria-label="${label}" title="${label}">${escapeHtml(heb(v.ref.split(':')[1]))}</i>`;
    }).join('');
    box.innerHTML = `<div class="top"><b>${escapeHtml(SECTION_LABEL[s.id] || s.title)}</b><span>${Math.round(mastery(s.id) * 100)}%</span></div><div class="cells">${cellsHtml}</div>`;
    wrap.appendChild(box);
  }
}

// ---------- settings view ----------

function toleranceWord() {
  const t = store.settings.tolerance;
  return t > 1.05 ? '(סלחני)' : t < 0.95 ? '(מחמיר)' : '(רגיל)';
}

function showTolerance() {
  const t = store.settings.tolerance;
  $('sToleranceVal').textContent = toleranceWord();
  const bySound = canCheckSound();
  $('sToleranceHelp').textContent = bySound
    ? t > 1.05 ? 'מסמן רק מילה שכמעט בטוח שיש בה טעות. חלק מהטעויות לא יסומנו.'
      : t < 0.95 ? 'מסמן כל מילה שנשמעת שונה מהקורא. יהיו גם סימונים מיותרים.' : 'מסמן מילה רק כשהיא נשמעת שונה בבירור מהקורא.'
    : t > 1.05
    ? 'מספיק שהמילה נשמעת דומה. עד שתי מילים ברצף שהטלפון לא קלט לא נחשבות טעות.'
    : t < 0.95 ? 'כל מילה צריכה להישמע כמעט בדיוק, וכל מילה שלא נקלטה נחשבת חסרה.'
      : 'סטיות קטנות מתקבלות. מילה בודדת שהטלפון לא קלט לא נחשבת טעות.';
}

function renderSettings() {
  $('sDate').value = store.settings.date;
  const sel = $('sFocus');
  sel.innerHTML = '';
  if (DATA) {
    for (const s of DATA.sections) {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = SECTION_LABEL[s.id] || s.title;
      if (s.id === store.settings.focus) opt.selected = true;
      sel.appendChild(opt);
    }
  }
  $('sTolerance').value = store.settings.tolerance;
  showTolerance();
  $('sFileState').textContent = recordingUrl
    ? 'מנגן מהקובץ ששמור במכשיר הזה, והבדיקה משווה את הקול שלו לקורא.'
    : 'כרגע מנגן מ-YouTube, והבדיקה נעשית בזיהוי דיבור, שפחות מתאים לקריאה בתורה. עם קובץ ההקלטה הבדיקה משווה ישירות לקורא.';
  $('sChooseFile').textContent = recordingUrl ? 'החלפת הקובץ' : 'בחירת קובץ';
  $('sRemoveFile').hidden = !recordingUrl;
  $('sSpeechCheck').checked = store.settings.speechCheck;
  $('sAutoStart').checked = store.settings.autoStart;
  $('sAdaptive').checked = store.settings.adaptive;
  $('sShowNikud').checked = store.settings.showNikud;
}

$('sDate').onchange = (e) => { store.settings.date = e.target.value || DEFAULT_SETTINGS.date; saveStore(); };
$('sFocus').onchange = (e) => { store.settings.focus = e.target.value; saveStore(); };
$('sTolerance').oninput = (e) => {
  store.settings.tolerance = Number(e.target.value);
  showTolerance();
  saveStore();
};
$('sSpeechCheck').onchange = (e) => { store.settings.speechCheck = e.target.checked; saveStore(); };
$('sAutoStart').onchange = (e) => { store.settings.autoStart = e.target.checked; saveStore(); };
$('sAdaptive').onchange = (e) => { store.settings.adaptive = e.target.checked; saveStore(); };
$('sShowNikud').onchange = (e) => { store.settings.showNikud = e.target.checked; saveStore(); };

let resetArmed = false;
$('sReset').onclick = () => {
  if (!resetArmed) {
    resetArmed = true;
    $('sReset').textContent = 'לחץ שוב לאישור האיפוס';
    setTimeout(() => { resetArmed = false; $('sReset').textContent = 'איפוס ההתקדמות של העלייה שבמוקד'; }, 4000);
    return;
  }
  resetArmed = false;
  $('sReset').textContent = 'איפוס ההתקדמות של העלייה שבמוקד';
  const id = store.settings.focus;
  store.progress[id] = { verses: {} };
  saveStore();
  toast('ההתקדמות אופסה.');
};

// ---------- header / tabs ----------

$('back').onclick = () => switchView('home');
for (const b of document.querySelectorAll('#tabs [data-view]')) {
  b.onclick = () => switchView(b.dataset.view);
}

// ---------- boot ----------

function loadData() {
  return fetch('data.json', { cache: 'no-store' })
    .then((r) => { if (!r.ok) throw new Error('http ' + r.status); return r.json(); })
    .then((json) => { DATA = json; })
    .catch(() => { DATA = null; })
    .finally(() => {
      if (view === 'home') renderHome();
      else if (view === 'settings') renderSettings();
      else if (view === 'progress') renderProgress();
    });
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden && view === 'practice') stopActivity();
});

document.querySelector('.checknote').textContent = WORDS_ONLY_NOTICE;

switchView('home');
loadData();
recordingLoaded.then(() => {
  if (view === 'settings') renderSettings();
  if (view === 'practice' && !cur.attemptKind && !cur.busy) renderPractice();
});
