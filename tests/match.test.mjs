import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchWords, matchHypotheses, scorePercent, wordSimilarity, normalizeWord } from '../match.js';

// A real verse (Exodus 27:20, bare letters as they appear in the Torah text).
const V27_20 = ['ואתה', 'תצוה', 'את', 'בני', 'ישראל', 'ויקחו', 'אליך', 'שמן', 'זית', 'זך', 'כתית', 'למאור', 'להעלת', 'נר', 'תמיד'];
// Exodus 27:21, which contains the Tetragrammaton.
const V27_21 = ['באהל', 'מועד', 'מחוץ', 'לפרכת', 'אשר', 'על', 'העדת', 'יערך', 'אתו', 'אהרן', 'ובניו', 'מערב', 'עד', 'בקר', 'לפני', 'יהוה', 'חקת', 'עולם', 'לדרתם', 'מאת', 'בני', 'ישראל'];

function allStatus(results, status) {
  return results.every(r => r.status === status);
}

test('perfect reading scores 100 and every word is ok', () => {
  const results = matchWords(V27_20, V27_20);
  assert.equal(results.length, V27_20.length);
  assert.ok(allStatus(results, 'ok'), JSON.stringify(results));
  assert.equal(scorePercent(results), 100);
});

test('plene (ASR) spelling of the same words still reads as ok', () => {
  // Speech recognition tends to write matres lectionis the Torah omits.
  const heard = ['ואתה', 'תצווה', 'את', 'בני', 'ישראל', 'ויקחו', 'אליך', 'שמן', 'זית', 'זך', 'כתית', 'למאור', 'להעלות', 'נר', 'תמיד'];
  const results = matchWords(V27_20, heard);
  assert.ok(allStatus(results, 'ok'), JSON.stringify(results));
});

test('one wrong word is flagged, the rest stay ok', () => {
  const heard = V27_20.slice();
  heard[7] = 'מחשב'; // "שמן" (oil) swapped for an unrelated word "מחשב" (computer)
  const results = matchWords(V27_20, heard);
  assert.equal(results[7].status, 'wrong', JSON.stringify(results[7]));
  const others = results.filter((_, i) => i !== 7);
  assert.ok(allStatus(others, 'ok'), JSON.stringify(results));
});

test('a skipped word is reported missing on the strict setting', () => {
  const heard = V27_20.filter((_, i) => i !== 4); // drop "ישראל"
  const results = matchWords(V27_20, heard, { tolerance: 0.75 });
  const statuses = results.map(r => r.status);
  assert.equal(statuses.filter(s => s === 'missing').length, 1);
  assert.equal(statuses[4], 'missing');
  // everything else still lines up correctly
  assert.ok(statuses.filter((_, i) => i !== 4).every(s => s === 'ok'));
});

test('two expected words merged into one heard token are both credited', () => {
  // "את" + "בני" said together, recognized as a single run-on token.
  const heard = ['ואתה', 'תצוה', 'אתבני', 'ישראל', 'ויקחו', 'אליך', 'שמן', 'זית', 'זך', 'כתית', 'למאור', 'להעלת', 'נר', 'תמיד'];
  const results = matchWords(V27_20, heard);
  assert.equal(results[2].status, 'ok', JSON.stringify(results[2])); // "את"
  assert.equal(results[3].status, 'ok', JSON.stringify(results[3])); // "בני"
  assert.ok(scorePercent(results) >= 90);
});

test('one expected word split across two heard tokens is credited', () => {
  // "ויקחו" recognized as two separate tokens "וי" + "קחו".
  const heard = ['ואתה', 'תצוה', 'את', 'בני', 'ישראל', 'וי', 'קחו', 'אליך', 'שמן', 'זית', 'זך', 'כתית', 'למאור', 'להעלת', 'נר', 'תמיד'];
  const results = matchWords(V27_20, heard);
  assert.equal(results[5].status, 'ok', JSON.stringify(results[5])); // "ויקחו"
});

test('the divine name heard as a spoken substitute counts as correct', () => {
  const heard = V27_21.slice();
  const holyIdx = V27_21.indexOf('יהוה');
  for (const sub of ['אדוני', 'אדוניי', 'דוני', 'השם', "ה'"]) {
    const h = heard.slice();
    h[holyIdx] = sub;
    const results = matchWords(V27_21, h);
    assert.equal(results[holyIdx].status, 'ok', `substitute "${sub}" should read as ok, got ${results[holyIdx].status}`);
  }
});

test('an unrelated passage scores low', () => {
  const unrelated = ['בראשית', 'ברא', 'אלהים', 'את', 'השמים', 'ואת', 'הארץ', 'והארץ', 'היתה', 'תהו', 'ובהו'];
  const results = matchWords(V27_20, unrelated);
  assert.ok(scorePercent(results) < 35, `expected a low score, got ${scorePercent(results)}`);
});

test('empty heard input marks every expected word missing, score 0', () => {
  const results = matchWords(V27_20, []);
  assert.equal(results.length, V27_20.length);
  assert.ok(allStatus(results, 'missing'));
  assert.equal(scorePercent(results), 0);
});

test('empty expected input returns an empty result with no throw', () => {
  assert.deepEqual(matchWords([], []), []);
  assert.deepEqual(matchWords([], ['משהו']), []);
  assert.equal(scorePercent([]), 0);
});

test('normalizeWord strips niqud and teamim, keeps bare letters', () => {
  assert.equal(normalizeWord('וְאַתָּ֞ה'), 'ואתה');
  assert.equal(normalizeWord('אֶת־'), 'את');
});

test('wordSimilarity: identical word is 1, unrelated words are low', () => {
  assert.equal(wordSimilarity('שלום', 'שלום'), 1);
  assert.ok(wordSimilarity('שלום', 'מחשב') < 0.5);
});

test('a wrong word is not hidden behind its correctly read neighbour', () => {
  const r = matchWords(['להעלת', 'נר', 'תמיד'], ['להעלות', 'שולחן', 'תמיד']);
  assert.deepEqual(r.map((x) => x.status), ['ok', 'wrong', 'ok']);
});

test('the Name with a prefix is read ladonai', () => {
  for (const said of ['לאדוני', 'לאדני', 'להשם', 'לה׳']) {
    const r = matchWords(['ריח', 'ניחוח', 'אשה', 'ליהוה'], ['ריח', 'ניחוח', 'אישה', said]);
    assert.deepEqual(r.map((x) => x.status), ['ok', 'ok', 'ok', 'ok'], said);
  }
  assert.ok(wordSimilarity('ליהוה', 'לאהרן') < 0.6);
});

test('numbers written as digits by the recogniser', () => {
  const st = (e, h) => matchWords(e.split(' '), h.split(' ')).map((x) => x.status).join();
  assert.equal(st('לשני עשר שבט', 'ל-12 שבט'), 'ok,ok,ok');
  assert.equal(st('שתים עשרה על שמות', '12 על שמות'), 'ok,ok,ok,ok');
  assert.equal(st('פר אחד בן בקר', 'פר 1 בן בקר'), 'ok,ok,ok,ok');
  assert.equal(st('שבעת ימים', '7 ימים'), 'ok,ok');
  assert.equal(st('שבעת ימים', '8 ימים'), 'wrong,ok');
});

test('a broken tolerance value falls back to the default', () => {
  assert.equal(scorePercent(matchWords(V27_20, V27_20, { tolerance: 'abc' })), 100);
});

test('stopping early keeps credit for the words that were read', () => {
  const verse = 'באהל מועד מחוץ לפרכת אשר על העדת יערך אתו אהרן ובניו מערב עד בקר לפני יהוה חקת עולם לדרתם מאת בני ישראל'.split(' ');
  const r = matchWords(verse, ['באוהל', 'מועד', 'מחוץ', 'לפרוכת']);
  assert.deepEqual(r.slice(0, 4).map((x) => x.status), ['ok', 'ok', 'ok', 'ok']);
  assert.ok(r.slice(4).every((x) => x.status === 'missing'));
});

const READ = 'ואתה תצוה את בני ישראל ויקחו אליך שמן זית זך'.split(' ');
const without = (...gone) => READ.filter((_, i) => !gone.includes(i));
const statuses = (heard, tolerance) => matchWords(READ, heard, { tolerance }).map((r) => r.status);

test('the sensitivity setting decides what a word that was not caught means', () => {
  assert.equal(statuses(without(4), 0.75)[4], 'missing');
  assert.equal(statuses(without(4), 1)[4], 'unsure');
  assert.deepEqual(statuses(without(4, 5), 1).slice(4, 6), ['missing', 'missing']);
  assert.deepEqual(statuses(without(4, 5), 1.3).slice(4, 6), ['unsure', 'unsure']);
  assert.deepEqual(statuses(without(4, 5, 6), 1.3).slice(4, 7), ['missing', 'missing', 'missing']);
});

test('unsure words neither help nor hurt the score', () => {
  assert.equal(scorePercent(matchWords(READ, without(4), { tolerance: 1 })), 100);
  assert.equal(scorePercent(matchWords(READ, without(4), { tolerance: 0.75 })), 90);
});

test('a mostly unread passage is not excused, at any setting', () => {
  for (const tolerance of [0.75, 1, 1.3]) {
    assert.ok(!statuses(['ואתה', 'את', 'ישראל'], tolerance).includes('unsure'));
  }
});

test('a word counts when any guess of the recogniser had it', () => {
  const heard = [...READ]; heard[1] = 'מחשב';
  const st = (tolerance) => matchHypotheses(READ, [heard, READ.slice(0, 3)], { tolerance })[1].status;
  assert.equal(st(1), 'ok');
  assert.equal(st(0.75), 'wrong'); // strict: only the final version counts
});
