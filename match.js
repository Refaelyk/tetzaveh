// match.js — pure functions for comparing what the boy read aloud against the
// expected Torah text. No DOM, no browser APIs: usable from the app and from
// `node --test` alike. This checks WORDS only, never the cantillation melody.
//
// Exported:
//   normalizeWord(w)            -> string, letters only (no niqud/teamim/punctuation)
//   wordSimilarity(a, b)        -> 0..1, 1 = identical sound-alike
//   matchWords(expected, heard, {tolerance}) -> [{word, status}] aligned 1:1 with `expected`
//   scorePercent(results)       -> 0..100 integer
//   matchMessage(percent)       -> short honest Hebrew message
//   WORDS_ONLY_NOTICE           -> the honesty line about melody not being checked

// ---------- normalization ----------

// Final (sofit) letters read the same as their regular form.
const SOFIT = { 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' };

// Letters that sound alike (or identical) in spoken Israeli Hebrew; a
// substitution within a group is a "near miss", not a different word.
// Group index -> cheap substitution cost between any two members.
const SOUND_GROUPS = [
  ['ט', 'ת'],
  ['כ', 'ק', 'ח'],
  ['ס', 'ש'],
  ['א', 'ע', 'ה'],
  ['ב', 'ו'],
];
const soundGroupOf = new Map();
SOUND_GROUPS.forEach((g, gi) => g.forEach(ch => soundGroupOf.set(ch, gi)));

// Letters that are often added (plene spelling, ASR tends to write out
// vowels) where the Torah text is written defectively. Insertions/deletions
// of these are cheap, not free (a real letter was still said or not said).
const MATRES = new Set(['ו', 'י']);

const HOLY_NAME = 'יהוה';
// Spoken substitutes for the Tetragrammaton that must count as correct.
const DIVINE_VARIANTS = new Set(['אדוני', 'אדוניי', 'אדני', 'דוני', 'השם', 'ה׳', 'יהוה']);
// The Name with a prefix, e.g. ליהוה read "לאדוני". \u05F3 is a geresh.
const PREFIXES = 'ולבכמשה';
function isDivineReading(e, h) {
  if (e === HOLY_NAME) return DIVINE_VARIANTS.has(h);
  if (e.length !== 5 || !e.endsWith(HOLY_NAME) || !PREFIXES.includes(e[0])) return false;
  return h[0] === e[0] && DIVINE_VARIANTS.has(h.slice(1));
}

// Speech recognition often writes a spoken number as digits ("12", "ל-12").
const NUMBER_WORDS = new Map(Object.entries({
  1: 'אחד אחת', 2: 'שני שתי שנים שתים שניים שתיים', 3: 'שלש שלשה שלשת', 4: 'ארבע ארבעה ארבעת',
  5: 'חמש חמשה', 6: 'שש ששה ששת', 7: 'שבע שבעה שבעת', 8: 'שמנה', 9: 'תשעה', 10: 'עשר עשרה',
  12: 'שניעשר שניםעשר שתיםעשרה שתיעשרה',
}).flatMap(([n, forms]) => forms.split(' ').map((f) => [foldWord(f), n])));
function numberValue(folded) {
  return NUMBER_WORDS.get(folded) ??
    (PREFIXES.includes(folded[0]) ? NUMBER_WORDS.get(folded.slice(1)) : undefined);
}
const digitsIn = (raw) => /^[\u05D0-\u05EA]?[-־]?(\d+)$/.exec(String(raw || '').trim())?.[1];

function foldLetter(ch) {
  return SOFIT[ch] || ch;
}

// Strip niqud/teamim (U+0591-U+05C7), maqaf, punctuation, geresh/gershayim
// variants collapsed to a single mark, whitespace trimmed. Keeps bare
// Hebrew letters (and a trailing geresh for words like ה׳).
export function normalizeWord(w) {
  if (!w) return '';
  let s = String(w)
    .normalize('NFC')
    .replace(/[\u0591-\u05C7]/g, '')   // niqud + teamim
    .replace(/[\u0022\u201C\u201D]/g, '\u05F4')  // " -> gershayim
    .replace(/[\u2018\u2019]/g, '\u05F3')        // ' -> geresh
    .replace(/[־\-]/g, '')             // maqaf
    .replace(/[^\u05D0-\u05EA\u05F3\u05F4]/g, ''); // keep only Hebrew letters + geresh/gershayim
  return s;
}

function foldWord(s) {
  return Array.from(s).map(foldLetter).join('');
}

// ---------- letter / word distance ----------

function letterCost(a, b) {
  if (a === b) return 0;
  const fa = foldLetter(a), fb = foldLetter(b);
  if (fa === fb) return 0;
  const ga = soundGroupOf.get(fa), gb = soundGroupOf.get(fb);
  if (ga !== undefined && ga === gb) return 0.3;
  return 1;
}

function indelCost(ch) {
  return MATRES.has(foldLetter(ch)) ? 0.25 : 1;
}

// Weighted Levenshtein distance between two already-normalized strings.
function rawDistance(a, b) {
  const n = a.length, m = b.length;
  if (n === 0) return m === 0 ? 0 : Array.from(b).reduce((s, c) => s + indelCost(c), 0);
  if (m === 0) return Array.from(a).reduce((s, c) => s + indelCost(c), 0);
  let prev = new Array(m + 1).fill(0);
  for (let j = 1; j <= m; j++) prev[j] = prev[j - 1] + indelCost(b[j - 1]);
  for (let i = 1; i <= n; i++) {
    const cur = new Array(m + 1).fill(0);
    cur[0] = prev[0] + indelCost(a[i - 1]);
    for (let j = 1; j <= m; j++) {
      const sub = prev[j - 1] + letterCost(a[i - 1], b[j - 1]);
      const del = prev[j] + indelCost(a[i - 1]);
      const ins = cur[j - 1] + indelCost(b[j - 1]);
      cur[j] = Math.min(sub, del, ins);
    }
    prev = cur;
  }
  return prev[m];
}

// 0..1 similarity between two raw (un-normalized) word strings.
export function wordSimilarity(expectedRaw, heardRaw) {
  const e = normalizeWord(expectedRaw);
  const h = normalizeWord(heardRaw);
  const digits = digitsIn(heardRaw);
  if (digits) return numberValue(foldWord(e)) === digits ? 1 : 0;
  if (!e && !h) return 1;
  if (!e || !h) return 0;
  if (e === h) return 1;
  // Tetragrammaton spoken as a substitute word: treat as a perfect match.
  if (isDivineReading(e, h)) return 1;
  const dist = rawDistance(e, h);
  const maxLen = Math.max(e.length, h.length) || 1;
  return Math.max(0, 1 - dist / maxLen);
}

// ---------- alignment ----------

const MISSING_COST = 0.9;  // expected word skipped entirely (not said / not heard)
const EXTRA_COST = 0.35;   // heard token that matches nothing (filler, false pickup)

// A word that is close enough costs its distance. A different word costs
// slightly less than "one skipped + one extra", and never so little that the
// alignment would rather bend correct neighbours around it.
function pairCost(sim, okThreshold) {
  return sim >= okThreshold ? 1 - sim : 1.05 + (1 - sim) * 0.15;
}

// Joining two words into one must be clearly right: a close match, and a
// better one than either word alone. Otherwise a skipped or misread word
// could hide behind its correctly read neighbour.
const MERGE_MIN_SIM = 0.72;
const MERGE_PENALTY = 0.15;
function mergeSimilarity(partA, partB, whole) {
  const sim = wordSimilarity(partA + partB, whole);
  if (sim < MERGE_MIN_SIM) return -1;
  return sim > wordSimilarity(partA, whole) && sim > wordSimilarity(partB, whole) ? sim : -1;
}

// A merge is only plausible if the merged side's letter count is in the
// right ballpark for the other side — otherwise the "merge" is really one
// real word plus one missing/extra word, and the cheap substring-overlap
// score of edit distance would wrongly make that look like a good merge.
function lengthsPlausible(lenA, lenB) {
  const ratio = lenB / (lenA || 1);
  return ratio >= 0.65 && ratio <= 1.5;
}
const lenNorm = w => normalizeWord(w).length || 1;
const isNumberPair = (a, b, h) => !!digitsIn(h) && numberValue(foldWord(normalizeWord(a + b))) === digitsIn(h);

/**
 * Align the expected verse text against what speech recognition heard, and
 * classify each expected word as ok / wrong / missing.
 *
 * @param {string[]} expected - bare Torah words, in order
 * @param {string[]} heard - tokens from the recognizer, in order
 * @param {{tolerance?: number}} opts - tolerance: lower = stricter, higher =
 *   more forgiving. Matches the practice-settings "checking tolerance" slider
 *   (0.75 strict .. 1.3 lenient), default 1.
 * @returns {{word:string, status:'ok'|'wrong'|'missing'}[]} one entry per
 *   expected word, same order and length as `expected`.
 */
export function matchWords(expected, heard, opts = {}) {
  const tolerance = Number(opts.tolerance) > 0 ? Number(opts.tolerance) : 1;
  const okThreshold = Math.min(0.95, (opts.threshold ?? 0.6) / tolerance);
  expected = expected || [];
  heard = heard || [];
  const n = expected.length, m = heard.length;
  if (n === 0) return [];

  const INF = Infinity;
  // dp[i][j] = min cost aligning expected[0..i) with heard[0..j)
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(INF));
  // move[i][j] encodes which transition produced dp[i][j]
  const move = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(''));
  dp[0][0] = 0;
  for (let i = 0; i <= n; i++) {
    for (let j = 0; j <= m; j++) {
      if (i === 0 && j === 0) continue;
      let best = INF, bestMove = '';
      if (i > 0 && dp[i - 1][j] + MISSING_COST < best) {
        best = dp[i - 1][j] + MISSING_COST; bestMove = 'miss';
      }
      if (j > 0 && dp[i][j - 1] + EXTRA_COST < best) {
        best = dp[i][j - 1] + EXTRA_COST; bestMove = 'extra';
      }
      if (i > 0 && j > 0) {
        const c = dp[i - 1][j - 1] + pairCost(wordSimilarity(expected[i - 1], heard[j - 1]), okThreshold);
        if (c < best) { best = c; bestMove = 'match'; }
      }
      if (i >= 2 && j >= 1) {
        // two expected words merged into one heard token
        const sumLen = lenNorm(expected[i - 2]) + lenNorm(expected[i - 1]);
        if (lengthsPlausible(sumLen, lenNorm(heard[j - 1])) || isNumberPair(expected[i - 2], expected[i - 1], heard[j - 1])) {
          const sim = mergeSimilarity(expected[i - 2], expected[i - 1], heard[j - 1]);
          const c = dp[i - 2][j - 1] + 2 * (1 - sim) + MERGE_PENALTY;
          if (sim >= 0 && c < best) { best = c; bestMove = 'merge2to1'; }
        }
      }
      if (i >= 1 && j >= 2) {
        // one expected word split across two heard tokens
        const sumLen = lenNorm(heard[j - 2]) + lenNorm(heard[j - 1]);
        if (lengthsPlausible(lenNorm(expected[i - 1]), sumLen)) {
          const sim = mergeSimilarity(heard[j - 2], heard[j - 1], expected[i - 1]);
          const c = dp[i - 1][j - 2] + (1 - sim) + MERGE_PENALTY;
          if (sim >= 0 && c < best) { best = c; bestMove = 'merge1to2'; }
        }
      }
      dp[i][j] = best;
      move[i][j] = bestMove;
    }
  }

  // Backtrack from the cheapest end state at i=n (any j), then walk back.
  let j = m, bestJ = m, bestVal = dp[n][m];
  for (let jj = 0; jj <= m; jj++) {
    if (dp[n][jj] < bestVal) { bestVal = dp[n][jj]; bestJ = jj; }
  }
  j = bestJ;
  const statusAt = new Array(n).fill(null);
  let i = n;
  while (i > 0 || j > 0) {
    const mv = move[i][j];
    if (mv === 'miss') {
      statusAt[i - 1] = 'missing';
      i -= 1;
    } else if (mv === 'extra') {
      j -= 1;
    } else if (mv === 'match') {
      const sim = wordSimilarity(expected[i - 1], heard[j - 1]);
      statusAt[i - 1] = sim >= okThreshold ? 'ok' : 'wrong';
      i -= 1; j -= 1;
    } else if (mv === 'merge2to1') {
      const sim = wordSimilarity(expected[i - 2] + expected[i - 1], heard[j - 1]);
      const st = sim >= okThreshold ? 'ok' : 'wrong';
      statusAt[i - 1] = st; statusAt[i - 2] = st;
      i -= 2; j -= 1;
    } else if (mv === 'merge1to2') {
      const sim = wordSimilarity(expected[i - 1], heard[j - 2] + heard[j - 1]);
      statusAt[i - 1] = sim >= okThreshold ? 'ok' : 'wrong';
      i -= 1; j -= 2;
    } else {
      // Should not happen past (0,0); guard against infinite loop.
      if (i > 0) { statusAt[i - 1] = 'missing'; i -= 1; }
      else j -= 1;
    }
  }

  return expected.map((word, idx) => ({ word, status: statusAt[idx] || 'missing' }));
}

// ---------- scoring / messages ----------

export function scorePercent(results) {
  if (!results || results.length === 0) return 0;
  const ok = results.filter(r => r.status === 'ok').length;
  return Math.round((ok / results.length) * 100);
}

export const WORDS_ONLY_NOTICE = 'הבדיקה הזאת בודקת את המילים בלבד, לא את הניגון.';

export function matchMessage(percent) {
  if (percent >= 95) return 'מצוין! כמעט כל מילה במקום.';
  if (percent >= 80) return 'יפה מאוד — כמעט הכל נכון.';
  if (percent >= 60) return 'בסדר גמור, יש עוד כמה מילים לחדד.';
  if (percent >= 35) return 'כדאי לשמוע שוב את הקטע ולנסות פעם נוספת.';
  return 'כדאי להקשיב שוב בעיון ואז לחזור אחרי הקורא, מילה-מילה.';
}
