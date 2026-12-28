// compare.js — checks a reading by its SOUND, against the reader's own
// recording of the same words. No dictation and no spelling: both recordings
// are turned into a description of the voice every 10 ms, stretched onto each
// other (dynamic time warping), and every word is judged by how well his
// sound fits the reader's at that place. Pure functions, no DOM: runs in a
// worker, and in `node` for tests.
//
//   analyse(ref, me, words) -> {error} | {words, ...}   how well each word fits
//     ref, me: Float32Array, mono, 16 kHz. words: [{t0, t1}] seconds within ref.
//   judge(analysis, tolerance) -> {match, words: ['ok'|'wrong'|'missing']}
//     match false: too unlike the reader to say anything about single words
//
// Every word counts as read unless there is strong evidence against it: two
// people never sound alike, so a middling score says nothing.

export const RATE = 16000;
const HOP = 160, WIN = 400, FFT = 512, MELS = 24, CEPS = 9;
const DIM = CEPS * 2;

// ---------- features ----------

const hann = Float32Array.from({ length: WIN }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN - 1)));
const COS = Float32Array.from({ length: FFT / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / FFT));
const SIN = Float32Array.from({ length: FFT / 2 }, (_, i) => Math.sin((2 * Math.PI * i) / FFT));
const REV = Uint16Array.from({ length: FFT }, (_, i) => {
  let r = 0;
  for (let b = 0; b < 9; b++) r |= ((i >> b) & 1) << (8 - b);
  return r;
});

function fft(re, im) {
  for (let i = 0; i < FFT; i++) {
    const j = REV[i];
    if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let size = 2; size <= FFT; size *= 2) {
    const half = size / 2, step = FFT / size;
    for (let s = 0; s < FFT; s += size) {
      for (let k = 0; k < half; k++) {
        const c = COS[k * step], n = -SIN[k * step], a = s + k, b = a + half;
        const xr = re[b] * c - im[b] * n, xi = re[b] * n + im[b] * c;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
      }
    }
  }
}

// Power spectrum of every 10 ms, and the loudness of each in dB.
export function spectra(pcm) {
  const n = Math.max(0, Math.floor((pcm.length - WIN) / HOP) + 1);
  const bins = FFT / 2 + 1, pow = new Float32Array(n * bins), db = new Float32Array(n);
  const re = new Float32Array(FFT), im = new Float32Array(FFT);
  for (let f = 0; f < n; f++) {
    re.fill(0); im.fill(0);
    let e = 0;
    for (let i = 0; i < WIN; i++) {
      const x = pcm[f * HOP + i], y = x - 0.97 * (pcm[f * HOP + i - 1] ?? x);
      re[i] = y * hann[i]; e += x * x;
    }
    fft(re, im);
    for (let k = 0; k < bins; k++) pow[f * bins + k] = re[k] * re[k] + im[k] * im[k];
    db[f] = 10 * Math.log10(e / WIN + 1e-10);
  }
  return { n, bins, pow, db };
}

const mel = (f) => 2595 * Math.log10(1 + f / 700), unmel = (m) => 700 * (10 ** (m / 2595) - 1);

// Cepstra + their movement. `warp` stretches the frequency axis, so that a
// child's shorter throat can be compared with a grown man's.
export function cepstra(spec, warp = 1) {
  const { n, bins, pow } = spec;
  const lo = mel(120), hi = mel(5200);
  const edge = Array.from({ length: MELS + 2 }, (_, i) => (unmel(lo + ((hi - lo) * i) / (MELS + 1)) * warp * FFT) / RATE);
  const filters = [];
  for (let m = 0; m < MELS; m++) {
    const [a, b, c] = [edge[m], edge[m + 1], edge[m + 2]], w = [];
    for (let k = Math.max(0, Math.floor(a)); k <= Math.min(bins - 1, Math.ceil(c)); k++) {
      const v = k <= b ? (k - a) / (b - a) : (c - k) / (c - b);
      if (v > 0) w.push(k, v);
    }
    filters.push(w);
  }
  const cep = new Float32Array(n * CEPS), lm = new Float32Array(MELS);
  for (let f = 0; f < n; f++) {
    for (let m = 0; m < MELS; m++) {
      let s = 0; const w = filters[m];
      for (let i = 0; i < w.length; i += 2) s += pow[f * bins + w[i]] * w[i + 1];
      lm[m] = Math.log(s + 1e-7);
    }
    for (let c = 1; c <= CEPS; c++) {
      let s = 0;
      for (let m = 0; m < MELS; m++) s += lm[m] * Math.cos((Math.PI * c * (m + 0.5)) / MELS);
      cep[f * CEPS + c - 1] = s;
    }
  }
  const out = new Float32Array(n * DIM);
  for (let f = 0; f < n; f++) {
    for (let c = 0; c < CEPS; c++) {
      const at = (g) => cep[Math.min(n - 1, Math.max(0, g)) * CEPS + c];
      out[f * DIM + c] = at(f);
      out[f * DIM + CEPS + c] = 2 * (at(f + 2) - at(f - 2)) + at(f + 1) - at(f - 1);
    }
  }
  return { n, x: out };
}

// Level out the microphone and the room: zero mean and unit spread, measured
// where there is voice.
function normalise(feat, voiced) {
  const { n, x } = feat;
  for (let d = 0; d < DIM; d++) {
    let s = 0, q = 0, k = 0;
    for (let f = 0; f < n; f++) if (voiced[f]) { const v = x[f * DIM + d]; s += v; q += v * v; k++; }
    const m = s / (k || 1), sd = Math.sqrt(q / (k || 1) - m * m) || 1;
    for (let f = 0; f < n; f++) x[f * DIM + d] = (x[f * DIM + d] - m) / sd;
  }
  // unit length: the distance is then the angle between two sounds
  for (let f = 0; f < n; f++) {
    let l = 0;
    for (let d = 0; d < DIM; d++) l += x[f * DIM + d] ** 2;
    l = Math.sqrt(l) || 1;
    for (let d = 0; d < DIM; d++) x[f * DIM + d] /= l;
  }
  return feat;
}

function voicedFrames(db) {
  const sorted = Float32Array.from(db).sort();
  const loud = sorted[Math.floor(sorted.length * 0.95)], quiet = sorted[Math.floor(sorted.length * 0.05)];
  const limit = Math.max(quiet + 0.3 * (loud - quiet), loud - 32);
  return { voiced: Uint8Array.from(db, (v) => (v > limit ? 1 : 0)), loud };
}

function shrink(feat, k) {
  const n = Math.max(1, Math.floor(feat.n / k)), x = new Float32Array(n * DIM);
  for (let f = 0; f < n; f++) for (let g = 0; g < k; g++) for (let d = 0; d < DIM; d++) x[f * DIM + d] += feat.x[(f * k + g) * DIM + d];
  for (let f = 0; f < n; f++) {
    let l = 0;
    for (let d = 0; d < DIM; d++) l += x[f * DIM + d] ** 2;
    l = Math.sqrt(l) || 1;
    for (let d = 0; d < DIM; d++) x[f * DIM + d] /= l;
  }
  return { n, x };
}

function dist(A, a, B, b) {
  let s = 0; a *= DIM; b *= DIM;
  for (let d = 0; d < DIM; d++) s += A[a + d] * B[b + d];
  return 1 - s;
}

// ---------- time warping ----------

const EARLY = 0.82; // how much better a fit must be to say he stopped early
const SLIP = 0.05; // extra price for standing still in one of the recordings

// Best path from start to end of both; `band(i)` limits where to look.
function warpPath(R, M, band, mayStopEarly) {
  const lo = new Int32Array(R.n), off = new Int32Array(R.n + 1);
  for (let i = 0; i < R.n; i++) {
    const [a, b] = band ? band(i) : [0, M.n - 1];
    lo[i] = Math.max(0, a); off[i + 1] = off[i] + Math.min(M.n - 1, b) - lo[i] + 1;
  }
  const cost = new Float32Array(off[R.n]), from = new Uint8Array(off[R.n]);
  for (let i = 0; i < R.n; i++) {
    const w = off[i + 1] - off[i];
    for (let c = 0; c < w; c++) {
      const j = lo[i] + c, d = dist(R.x, i, M.x, j);
      let best = Infinity, mv = 0;
      if (i === 0 && j === 0) best = 0;
      if (c > 0) { const v = cost[off[i] + c - 1] + SLIP; if (v < best) { best = v; mv = 2; } }
      if (i > 0) {
        const p = j - lo[i - 1], pw = off[i] - off[i - 1];
        if (p >= 0 && p < pw) { const v = cost[off[i - 1] + p] + SLIP; if (v < best) { best = v; mv = 1; } }
        if (p >= 1 && p - 1 < pw) { const v = cost[off[i - 1] + p - 1] + d; if (v < best) { best = v; mv = 3; } }
      }
      cost[off[i] + c] = best + (mv === 3 ? 0 : d); from[off[i] + c] = mv;
    }
  }
  const path = [];
  let i = R.n - 1, j = M.n - 1, total = cost[off[R.n] - 1] / (R.n + M.n);
  if (mayStopEarly) {
    // he may have stopped before the end: a clearly better fit wins
    let end = i, least = total * EARLY;
    for (let k = Math.floor(R.n * 0.1); k < R.n - 1; k++) {
      const v = cost[off[k + 1] - 1] / (k + 1 + M.n);
      if (v < least) { least = v; end = k; }
    }
    if (end !== i) { i = end; total = least; }
  }
  while (i >= 0 && j >= 0) {
    path.push([i, j]);
    const mv = from[off[i] + j - lo[i]];
    if (mv === 3) { i--; j--; } else if (mv === 1) i--; else if (mv === 2) j--; else break;
  }
  return { path: path.reverse(), total };
}

// Coarse first, then in detail around the coarse path: long aliyot stay quick.
const AROUND = 60;
function align(R, M, rough, COARSE) {
  const lo = new Int32Array(R.n).fill(1e9), hi = new Int32Array(R.n).fill(-1);
  for (const [i, j] of rough.path) {
    for (let k = i * COARSE; k < Math.min(R.n, (i + 1) * COARSE); k++) {
      lo[k] = Math.min(lo[k], j * COARSE); hi[k] = Math.max(hi[k], (j + 1) * COARSE);
    }
  }
  for (let k = 1; k < R.n; k++) if (hi[k] < 0) { lo[k] = lo[k - 1]; hi[k] = M.n; }
  lo[0] = 0; hi[R.n - 1] = M.n;
  return warpPath(R, M, (i) => [lo[i] - AROUND, hi[i] + AROUND]);
}

// ---------- judging ----------

const WARPS = [0.88, 1, 1.12, 1.25, 1.38];

function segmentCost(R, a, b, M, c, d) {
  const cut = (F, p, q) => ({ n: q - p, x: F.x.subarray(p * DIM, q * DIM) });
  return warpPath(cut(R, a, b), cut(M, c, d)).total;
}

export function analyse(ref, me, words) {
  const rs = spectra(ref), ms = spectra(me);
  if (ms.n < 30) return { error: 'silence' };
  const rv = voicedFrames(rs.db), mv = voicedFrames(ms.db);
  if (mv.loud < -52) return { error: 'silence' };
  // cut the silence before and after his reading
  let a = 0, b = ms.n - 1;
  while (a < b && !mv.voiced[a]) a++;
  while (b > a && !mv.voiced[b]) b--;
  a = Math.max(0, a - 8); b = Math.min(ms.n - 1, b + 8);
  if (b - a < 30) return { error: 'silence' };
  const R = normalise(cepstra(rs), rv.voiced);
  const cut = (F) => ({ n: b - a + 1, x: F.x.subarray(a * DIM, (b + 1) * DIM) });
  const COARSE = R.n > 6000 ? 16 : 8, small = shrink(R, COARSE);
  let best = null;
  for (const warp of WARPS) {
    const M = cut(normalise(cepstra(ms, warp), mv.voiced));
    const rough = warpPath(small, shrink(M, COARSE), null, true);
    if (!best || rough.total < best.total) best = { warp, M, rough, total: rough.total };
  }
  // the part of the reader he got to
  const reached = best.rough.path.at(-1)[0] >= small.n - 1 ? R.n : Math.min(R.n, (best.rough.path.at(-1)[0] + 1) * COARSE);
  const M = best.M, { path, total } = align({ n: reached, x: R.x }, M, best.rough, COARSE);
  // his time span for every reader frame
  const first = new Int32Array(R.n).fill(-1), last = new Int32Array(R.n);
  for (const [i, j] of path) { if (first[i] < 0) first[i] = j; last[i] = j; }
  const fr = (t) => Math.min(R.n - 1, Math.max(0, Math.round((t * RATE) / HOP)));
  const spans = words.map((w) => { const p = fr(w.t0), q = Math.max(p + 5, fr(w.t1)); return [p, Math.min(R.n, q)]; });
  const out = spans.map(([p, end]) => {
    if (reached - p < 0.5 * (end - p)) return { p, q: end, c: 0, d: 0, len: end - p, mine: 0, unread: true };
    const q = Math.min(end, reached), c = first[p], d = Math.max(c + 1, last[q - 1] + 1);
    return { p, q, c, d, len: q - p, mine: d - c };
  });
  const rates = out.filter((w) => !w.unread).map((w) => w.mine / w.len).sort((x, y) => x - y), rate = rates[rates.length >> 1] || 1;
  for (const w of out) {
    w.stretch = w.mine / w.len / rate;
    if (w.mine < 6) { w.score = null; continue; }
    const own = segmentCost(R, w.p, w.q, M, w.c, w.d);
    // the same sound of his against other places in the reading: a word that
    // was read right fits its own place clearly better than the others
    const others = [];
    for (let k = 1; k <= 14; k++) {
      const s = Math.floor(((R.n - w.len) * ((k * 0.618) % 1)));
      if (s >= 0 && (s + w.len < w.p || s > w.q)) others.push(segmentCost(R, s, s + w.len, M, w.c, w.d));
    }
    const mean = others.reduce((x, y) => x + y, 0) / (others.length || 1);
    w.own = own; w.score = others.length >= 4 ? (mean - own) / mean : null;
  }
  // his seconds within `me`, for replaying one word
  const sec = (f) => ((f + a) * HOP) / RATE;
  return {
    warp: best.warp, rate, total, read: reached / R.n,
    words: out.map((w) => ({ score: w.score, stretch: w.stretch, len: w.len, unread: !!w.unread, t: [sec(w.c), sec(w.d)] })),
  };
}

// A word is marked when it scores below some part of his own usual score in this
// reading. The clearer the whole reading is, the more a low score means.
// far:   that part, when his voice is hard to match with the reader's (usual 0.3)
// near:  that part, when it matches well (usual 0.7)
// short: a word squeezed to less than this part of its usual length was skipped
// like:  usual score below which no verdict is given at all
const RULES = [
  { at: 0.75, far: 0.6, near: 0.72, short: 0.35, like: 0.22 },
  { at: 1, far: 0.42, near: 0.62, short: 0.3, like: 0.2 },
  { at: 1.3, far: 0.2, near: 0.45, short: 0.23, like: 0.18 },
];
const SHORT_WORD = 35; // frames; too little sound to call it wrong

export function ruleFor(tolerance) {
  const t = Number(tolerance) > 0 ? Math.min(1.3, Math.max(0.75, Number(tolerance))) : 1;
  const k = t <= 1 ? 0 : 1, a = RULES[k], b = RULES[k + 1], f = (t - a.at) / (b.at - a.at);
  return Object.fromEntries(Object.keys(a).map((key) => [key, a[key] + (b[key] - a[key]) * f]));
}

export function judge(analysis, tolerance) {
  const rule = ruleFor(tolerance);
  const sorted = analysis.words.filter((w) => !w.unread).map((w) => w.score ?? -1).sort((x, y) => x - y);
  const usual = sorted[sorted.length >> 1] ?? -1;
  const clear = Math.min(1, Math.max(0, (usual - 0.3) / 0.4));
  const share = rule.far + (rule.near - rule.far) * clear;
  const words = analysis.words.map((w) => {
    if (w.score === null || (w.stretch < rule.short && w.score < usual * 0.7)) return 'missing';
    return w.len >= SHORT_WORD && w.score < share * usual ? 'wrong' : 'ok';
  });
  return { match: usual >= rule.like, usual, words };
}
