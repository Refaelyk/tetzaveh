import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RATE, analyse, judge } from '../compare.js';

// A made-up voice: every "word" is a fixed run of vowel-like sounds.
let seed = 3;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const WORDS = Array.from({ length: 12 }, () => Array.from({ length: 5 }, () => [300 + rnd() * 500, 900 + rnd() * 1500, 2400 + rnd() * 900]));

function speak(ids, { pitch = 120, throat = 1, pace = 1 } = {}) {
  const out = new Array(RATE * 0.3).fill(0);
  const spans = [];
  for (const id of ids) {
    const from = out.length / RATE;
    for (const formants of WORDS[id]) {
      const n = Math.round(RATE * 0.12 * pace);
      for (let i = 0; i < n; i++) {
        const t = out.length / RATE;
        let s = 0;
        for (let h = 1; h * pitch < 5000; h++) {
          const f = h * pitch;
          s += formants.reduce((a, F) => a + 1 / (1 + ((f - F * throat) / 90) ** 2), 0) * Math.sin(2 * Math.PI * f * t);
        }
        out.push(s * 0.05 + (rnd() - 0.5) * 0.004);
      }
    }
    spans.push({ t0: from, t1: out.length / RATE });
  }
  for (let i = 0; i < RATE * 0.3; i++) out.push((rnd() - 0.5) * 0.004);
  return { pcm: Float32Array.from(out), spans };
}
const ALL = WORDS.map((_, i) => i);
const reader = speak(ALL);
const child = { pitch: 230, throat: 1.2, pace: 1.3 };
const check = (ids, tolerance = 1) => judge(analyse(reader.pcm, speak(ids, child).pcm, reader.spans), tolerance);

test('a child reading correctly, slower and higher, gets no marks at any setting', () => {
  for (const tolerance of [0.75, 1, 1.3]) {
    const r = check(ALL, tolerance);
    assert.ok(r.match);
    assert.deepEqual(r.words, ALL.map(() => 'ok'));
  }
});

test('a skipped word is found, and its neighbours are not blamed', () => {
  const r = check(ALL.filter((i) => i !== 5), 0.75);
  assert.notEqual(r.words[5], 'ok');
  assert.ok(r.words.filter((s) => s !== 'ok').length <= 2);
});

test('stopping early leaves only the rest unread', () => {
  const r = check(ALL.slice(0, 6));
  assert.deepEqual(r.words.slice(0, 5), Array(5).fill('ok'));
  assert.deepEqual(r.words.slice(7), Array(5).fill('missing'));
});

test('silence is an error, not a bad mark', () => {
  assert.equal(analyse(reader.pcm, new Float32Array(RATE * 2), reader.spans).error, 'silence');
  assert.equal(analyse(reader.pcm, new Float32Array(10), reader.spans).error, 'silence');
});

test('too unlike the reader: no verdict', () => {
  const words = ALL.map(() => ({ score: 0.1, stretch: 1, len: 60 }));
  assert.equal(judge({ words }, 1).match, false);
});

test('the clearer the reading, the more a low score counts', () => {
  const words = (scores) => ({ words: scores.map((score) => ({ score, stretch: 1, len: 60, unread: false })) });
  const clear = judge(words([0.74, 0.68, 0.73, 0.57, 0.65, 0.2, 0.63, 0.73, 0.71]), 1);
  assert.deepEqual(clear.words.map((w, i) => (w === 'ok' ? -1 : i)).filter((i) => i >= 0), [5]);
  const unclear = judge(words([0.3, 0.28, 0.33, 0.25, 0.35, 0.2, 0.31, 0.29, 0.3]), 1);
  assert.ok(unclear.words.every((w) => w === 'ok'));
});
