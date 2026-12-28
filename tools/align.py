#!/usr/bin/env python3
"""Align Torah-reading text words (text.json) to YouTube auto-caption tokens
(cap.iw-orig.json3) in time order, producing data.json: the same structure as
text.json, with "t": [start, end] (seconds, 2 decimals) added to every word,
and "c": 1 added to words whose time is interpolated or weakly matched.

Usage:
    python3 -I align.py <text.json> <captions.json3> <output data.json>

Pure Python 3 standard library only.
"""
import json
import sys

# ---------------------------------------------------------------------------
# Hebrew letter normalization / similarity tables
# ---------------------------------------------------------------------------

FINAL_MAP = {
    '\u05da': '\u05db',  # ך -> כ
    '\u05dd': '\u05de',  # ם -> מ
    '\u05df': '\u05e0',  # ן -> נ
    '\u05e3': '\u05e4',  # ף -> פ
    '\u05e5': '\u05e6',  # ץ -> צ
}
MATRES = set('\u05d5\u05d9\u05d0\u05d4')  # ו י א ה (matres lectionis)

SIM_GROUPS = [
    set('\u05d8\u05ea'),        # ט / ת
    set('\u05db\u05e7\u05d7'),  # כ / ק / ח
    set('\u05e1\u05e9'),        # ס / ש
    set('\u05d0\u05e2\u05d4'),  # א / ע / ה
    set('\u05d1\u05d5'),        # ב / ו
    set('\u05e6\u05e1'),        # צ / ס
]
LETTER_GROUP = {}
for _g in SIM_GROUPS:
    for _ch in _g:
        LETTER_GROUP.setdefault(_ch, set()).update(_g - {_ch})

DIVINE_NAME = '\u05d9\u05d4\u05d5\u05d4'  # יהוה
PREFIX_LETTERS = set('\u05d5\u05d1\u05db\u05dc\u05de\u05e9\u05d4')  # ו ב כ ל מ ש ה
_DIVINE_VARIANT_WORDS = [
    '\u05d0\u05d3\u05d5\u05e0\u05d9',    # אדוני
    '\u05d0\u05d3\u05d5\u05e0\u05d9\u05d9',  # אדוניי
    '\u05d3\u05d5\u05e0\u05d9',          # דוני
    '\u05d0\u05d3\u05e0\u05d9',          # אדני
]


def normalize(w):
    """Strip maqaf and fold final letters to their regular form."""
    w = w.strip().replace('\u05be', '')
    return ''.join(FINAL_MAP.get(ch, ch) for ch in w)


DIVINE_VARIANTS_NORM = {normalize(v) for v in _DIVINE_VARIANT_WORDS}


def letter_sub_cost(a, b):
    if a == b:
        return 0.0
    if b in LETTER_GROUP.get(a, ()):
        return 0.3
    return 1.0


def weighted_edit_distance(a, b):
    """Levenshtein distance with: matres lectionis cheap to insert/delete,
    similar-sounding letters cheap to substitute."""
    n, m = len(a), len(b)
    if n == 0 and m == 0:
        return 0.0
    prev = [0.0] * (m + 1)
    for j in range(1, m + 1):
        bj = b[j - 1]
        prev[j] = prev[j - 1] + (0.2 if bj in MATRES else 1.0)
    for i in range(1, n + 1):
        ai = a[i - 1]
        cur = [0.0] * (m + 1)
        delc = 0.2 if ai in MATRES else 1.0
        cur[0] = prev[0] + delc
        for j in range(1, m + 1):
            bj = b[j - 1]
            sub = prev[j - 1] + letter_sub_cost(ai, bj)
            dele = prev[j] + delc
            insc = 0.2 if bj in MATRES else 1.0
            ins = cur[j - 1] + insc
            v = sub
            if dele < v:
                v = dele
            if ins < v:
                v = ins
            cur[j] = v
        prev = cur
    return prev[m]


_cost_cache = {}


def word_cost(text_word, cap_token):
    """Normalized fuzzy mismatch cost in [0, ~1.3] between a bare text word
    and a raw caption token. 0 = identical after normalization."""
    key = (text_word, cap_token)
    c = _cost_cache.get(key)
    if c is not None:
        return c
    a = normalize(text_word)
    b = normalize(cap_token)
    if a == b:
        c = 0.0
    elif a == DIVINE_NAME and b in DIVINE_VARIANTS_NORM:
        c = 0.05  # known systematic mis-transcription of the Divine Name
    elif a.endswith(DIVINE_NAME) and len(a) > len(DIVINE_NAME) and _prefixed_divine_match(a, b):
        c = 0.05
    else:
        d = weighted_edit_distance(a, b)
        denom = max(len(a), len(b), 1)
        c = d / denom
    _cost_cache[key] = c
    return c


def match_cost(text_word, cap_token):
    """A barely similar pair is still useful (the captions garble words at the
    right moment) but must not outbid properly heard neighbours."""
    c = word_cost(text_word, cap_token)
    return c if c <= 0.5 else 0.8 + 0.3 * c


def merge_cost(part1, part2, whole, parts_are_captions):
    """Cost of reading two words as one. Only allowed when the pair fits
    better than either word alone; otherwise a word the captions missed would
    steal the time of its correctly heard neighbour."""
    def cost(part):
        return word_cost(whole, part) if parts_are_captions else word_cost(part, whole)
    joined = cost(part1 + part2)
    if joined >= min(cost(part1), cost(part2)):
        return float('inf')
    return joined + MERGE_PENALTY


def _prefixed_divine_match(a, b):
    prefix_a = a[:-len(DIVINE_NAME)]
    if not (0 < len(prefix_a) <= 2 and all(ch in PREFIX_LETTERS for ch in prefix_a)):
        return False
    for variant in DIVINE_VARIANTS_NORM:
        if b.endswith(variant) and len(b) > len(variant) and b[:-len(variant)] == prefix_a:
            return True
    return False


# ---------------------------------------------------------------------------
# DP alignment parameters
# ---------------------------------------------------------------------------

SKIP_TEXT = 1.05     # cost of leaving a text word unmatched (to interpolate)
SKIP_CAP = 1.05      # cost of leaving a caption token unused
MERGE_PENALTY = 0.12  # extra cost for invoking a 1-2 / 2-1 match
STRONG_THRESHOLD = 0.12  # word_cost <= this => "strong" (no c:1 on this basis)

MIN_WORD_DUR = 0.12
PRE_FIRST_WORD_PAD = 0.15
MAX_LAST_WORD_DURATION = 7.0  # cap for a section/clip-final word's duration


def extract_tokens(cap):
    """Return list of (token_text, time_seconds) in order, dropping bracketed
    tokens such as [מוזיקה]."""
    tokens = []
    for ev in cap['events']:
        segs = ev.get('segs')
        if not segs:
            continue
        base = ev.get('tStartMs', 0)
        for seg in segs:
            txt = seg.get('utf8', '')
            off = seg.get('tOffsetMs', 0) or 0
            t = (base + off) / 1000.0
            for tok in txt.split():
                tok = tok.strip()
                if not tok or tok.startswith('['):
                    continue
                tokens.append((tok, t))
    return tokens


def caption_track_duration(cap):
    best = 0.0
    for ev in cap['events']:
        end = (ev.get('tStartMs', 0) + ev.get('dDurationMs', 0)) / 1000.0
        if end > best:
            best = end
    return best


def align(flat_words, tokens):
    """Global DP alignment of text words to caption tokens, in time order.
    Allows 1-1, 1-2, 2-1 matches plus skipping either side.
    Returns (anchor_time, anchor_cost) indexed like flat_words; None where
    a word has no caption anchor (to be interpolated)."""
    N = len(flat_words)
    M = len(tokens)
    band = max(150, abs(N - M) * 4 + 80)

    NEG = float('inf')
    rows = [None] * (N + 1)  # rows[i] = {j: (cost, backptr)}

    def jrange(i):
        lo = max(0, i - band)
        hi = min(M, i + band)
        return lo, hi

    rows[0] = {}
    lo, hi = jrange(0)
    for j in range(lo, hi + 1):
        rows[0][j] = (j * SKIP_CAP, 'IC')
    rows[0][0] = (0.0, 'S')

    for i in range(1, N + 1):
        lo, hi = jrange(i)
        rowi = {}
        row_prev = rows[i - 1]
        row_prev2 = rows[i - 2] if i >= 2 else {}
        text_word = flat_words[i - 1]['d']
        text_word2 = (flat_words[i - 2]['d'] + flat_words[i - 1]['d']) if i >= 2 else None
        for j in range(lo, hi + 1):
            best_cost = NEG
            best_bp = None
            if j == 0:
                best_cost = i * SKIP_TEXT
                best_bp = 'IT'
            else:
                cap_tok, _ = tokens[j - 1]
                pv = row_prev.get(j - 1)
                if pv is not None:
                    c = pv[0] + match_cost(text_word, cap_tok)
                    if c < best_cost:
                        best_cost, best_bp = c, 'M'
                pv = row_prev.get(j)
                if pv is not None:
                    c = pv[0] + SKIP_TEXT
                    if c < best_cost:
                        best_cost, best_bp = c, 'IT'
                pv = rowi.get(j - 1)
                if pv is not None:
                    c = pv[0] + SKIP_CAP
                    if c < best_cost:
                        best_cost, best_bp = c, 'IC'
                if text_word2 is not None:
                    pv = row_prev2.get(j - 1)
                    if pv is not None:
                        c = pv[0] + merge_cost(flat_words[i - 2]['d'], text_word, cap_tok, False)
                        if c < best_cost:
                            best_cost, best_bp = c, 'MT2'
                if j >= 2:
                    pv = row_prev.get(j - 2)
                    if pv is not None:
                        cap_tok1, _ = tokens[j - 2]
                        cap_tok2, _ = tokens[j - 1]
                        c = pv[0] + merge_cost(cap_tok1, cap_tok2, text_word, True)
                        if c < best_cost:
                            best_cost, best_bp = c, 'MC2'
            if best_bp is not None:
                rowi[j] = (best_cost, best_bp)
        rows[i] = rowi

    if M not in rows[N]:
        raise RuntimeError(f"Alignment band too narrow: final cell (N={N}, M={M}) unreachable")

    i, j = N, M
    anchor_time = [None] * N
    anchor_cost = [None] * N
    while not (i == 0 and j == 0):
        cost, bp = rows[i][j]
        if bp == 'S':
            break
        if bp == 'M':
            cap_tok, cap_t = tokens[j - 1]
            anchor_time[i - 1] = cap_t
            anchor_cost[i - 1] = word_cost(flat_words[i - 1]['d'], cap_tok)
            i, j = i - 1, j - 1
            # The captions sometimes write one drawn-out word as two pieces.
            # An unused token just before, resembling this word, is its start.
            if j > 0 and rows[i][j][1] == 'IC':
                piece, piece_t = tokens[j - 1]
                if word_cost(flat_words[i]['d'], piece) <= 0.6:
                    anchor_time[i] = piece_t
        elif bp == 'IT':
            i = i - 1
        elif bp == 'IC':
            j = j - 1
        elif bp == 'MT2':
            cap_tok, cap_t = tokens[j - 1]
            # Two text words merged into one caption token: anchor the first
            # at the token time; the second is left to interpolate between
            # this anchor and the next one.
            anchor_time[i - 2] = cap_t
            anchor_cost[i - 2] = word_cost(flat_words[i - 2]['d'] + flat_words[i - 1]['d'], cap_tok)
            i, j = i - 2, j - 1
        elif bp == 'MC2':
            cap_tok1, cap_t1 = tokens[j - 2]
            cap_tok2, _ = tokens[j - 1]
            anchor_time[i - 1] = cap_t1
            anchor_cost[i - 1] = word_cost(flat_words[i - 1]['d'], cap_tok1 + cap_tok2)
            i, j = i - 1, j - 2
        else:
            raise RuntimeError('bad backptr')
    return anchor_time, anchor_cost


# ---------------------------------------------------------------------------
# Time assignment: interpolation, section correction, monotonic cleanup
# ---------------------------------------------------------------------------

# Places where the captions garble or repeat words, set by reading the caption
# times around them: (verse, word, seconds).
REVIEWED_ANCHORS = [
    ('28:43', 'בגשתם', 620.95),   # "וגישתם" covers both "או" and "בגשתם"
    ('28:43', 'אל', 621.52),
    ('29:14', 'ואת', 776.00),   # the token before is the end of המזבחה
    ('29:17', 'ורחצת', 807.96),  # after the captions' repeated "תנתח נתחו"
    ('29:17', 'קרבו', 809.32),
    ('29:17', 'וכרעיו', 810.80),
    ('29:29', 'בהם', 1013.84),  # written "והם"
]


def apply_reviewed_anchors(data, anchor_time):
    base = {}
    n = 0
    for section in data['sections']:
        for verse in section['verses']:
            base[verse['ref']] = (n, [w['d'] for w in verse['w']])
            n += len(verse['w'])
    for ref, word, seconds in REVIEWED_ANCHORS:
        start, words = base[ref]
        # the occurrence whose current time is closest
        spots = [start + k for k, w in enumerate(words) if w == word]
        if not spots:
            raise SystemExit(f'reviewed anchor not found: {ref} {word}')
        best = min(spots, key=lambda i: abs((anchor_time[i] or seconds) - seconds))
        anchor_time[best] = seconds


def interpolate_starts(flat_words, anchor_time):
    """Fill in start times for unmatched words by distributing the interval
    between neighbouring anchors in proportion to letter count."""
    N = len(flat_words)
    start = list(anchor_time)
    letters = [max(len(w['d']), 1) for w in flat_words]

    # global average seconds-per-letter from directly adjacent strong anchors,
    # used only as a fallback for edge runs with no anchor on one side.
    diffs = []
    for i in range(N - 1):
        if start[i] is not None and start[i + 1] is not None:
            dt = start[i + 1] - start[i]
            if dt > 0:
                diffs.append(dt / letters[i])
    avg_spl = (sum(diffs) / len(diffs)) if diffs else 0.3

    i = 0
    while i < N:
        if start[i] is not None:
            i += 1
            continue
        j = i
        while j < N and start[j] is None:
            j += 1
        # run is [i, j-1]; left anchor is i-1, right anchor is j (0-based)
        left_idx = i - 1
        right_idx = j if j < N else None
        left_time = start[left_idx] if left_idx >= 0 else None
        right_time = start[right_idx] if right_idx is not None else None
        run_letters = letters[i:j]
        total = sum(run_letters)

        if left_time is not None and right_time is not None:
            # Distribute the span proportionally by letter count, counting
            # the letters of BOTH bracketing anchor words too (not just the
            # run): this way the run's own words land strictly between
            # left_time and right_time, each getting a share proportional
            # to its length, rather than collapsing onto right_time.
            span = right_time - left_time
            full_total = letters[left_idx] + total + letters[right_idx]
            cum = letters[left_idx]
            for k in range(i, j):
                cum += letters[k]
                start[k] = left_time + span * (cum / full_total)
        elif right_time is not None:
            # run at the very start of the sequence: assume a constant
            # seconds-per-letter rate so the run's words precede right_time
            # by an amount proportional to their own letters plus the right
            # anchor's letters (so the last run word doesn't collapse onto it).
            full_total = total + letters[right_idx]
            est_span = avg_spl * full_total
            base = max(0.0, right_time - est_span)
            cum = 0
            for k in range(i, j):
                cum += letters[k]
                start[k] = base + avg_spl * cum
        elif left_time is not None:
            # run at the very end of the sequence
            cum = letters[left_idx]
            for k in range(i, j):
                cum += letters[k]
                start[k] = left_time + avg_spl * cum
        else:
            # entire sequence unmatched (shouldn't happen) - fall back to 0
            for k in range(i, j):
                start[k] = k * avg_spl
        i = j
    return start


def build_output(data, flat_words, anchor_time, anchor_cost, cap_track_duration):
    N = len(flat_words)
    start = interpolate_starts(flat_words, anchor_time)

    # Enforce strictly increasing starts with a minimum gap, in reading order.
    nudges = 0
    for i in range(1, N):
        if start[i] <= start[i - 1] + MIN_WORD_DUR:
            new_start = start[i - 1] + MIN_WORD_DUR
            if new_start != start[i]:
                nudges += 1
            start[i] = new_start
    if start[0] < 0:
        start[0] = 0.0

    # mark last word index of every section
    section_last_idx = []
    idx = 0
    for sec in data['sections']:
        n = sum(len(v['w']) for v in sec['verses'])
        section_last_idx.append(idx + n - 1)
        idx += n
    last_idx_set = set(section_last_idx)
    overall_last = N - 1

    end = [None] * N
    for i in range(N):
        if i == overall_last:
            continue  # handled below
        if i in last_idx_set:
            nxt = start[i + 1]
            candidate = nxt - PRE_FIRST_WORD_PAD
            capped = start[i] + MAX_LAST_WORD_DURATION
            e = min(candidate, capped)
            e = max(e, start[i] + MIN_WORD_DUR)
            end[i] = e
        else:
            end[i] = start[i + 1]

    # Final word of the whole text: no following word to bound it.
    last_sec = data['sections'][-1]
    orig_end = last_sec.get('end')
    candidates = [start[overall_last] + MAX_LAST_WORD_DURATION]
    if isinstance(orig_end, (int, float)) and orig_end > start[overall_last]:
        candidates.append(float(orig_end))
    if cap_track_duration and cap_track_duration > start[overall_last]:
        candidates.append(cap_track_duration)
    e_final = min(candidates)
    e_final = max(e_final, start[overall_last] + MIN_WORD_DUR)
    end[overall_last] = e_final

    # Round to 2 decimals, then re-enforce constraints on the rounded values.
    start_r = [round(s, 2) for s in start]
    for i in range(1, N):
        if start_r[i] < round(start_r[i - 1] + MIN_WORD_DUR, 2):
            start_r[i] = round(start_r[i - 1] + MIN_WORD_DUR, 2)
    end_r = [None] * N
    for i in range(N):
        if i == overall_last:
            e = round(end[i], 2)
        elif i in last_idx_set:
            nxt = start_r[i + 1]
            candidate = round(nxt - PRE_FIRST_WORD_PAD, 2)
            capped = round(start_r[i] + MAX_LAST_WORD_DURATION, 2)
            e = min(candidate, capped)
        else:
            e = start_r[i + 1]
        if e < start_r[i] + MIN_WORD_DUR:
            e = round(start_r[i] + MIN_WORD_DUR, 2)
        end_r[i] = e

    # Write times & quality flag back onto the (deep-copied) data structure.
    weak_count = 0
    interp_count = 0
    idx = 0
    for sec in data['sections']:
        for verse in sec['verses']:
            for w in verse['w']:
                t_cost = anchor_cost[idx]
                is_interp = anchor_time[idx] is None
                is_weak = (t_cost is not None and t_cost > STRONG_THRESHOLD)
                w['t'] = [start_r[idx], end_r[idx]]
                if is_interp or is_weak:
                    w['c'] = 1
                    if is_interp:
                        interp_count += 1
                    else:
                        weak_count += 1
                idx += 1

    # Correct section start/end from first/last word.
    idx = 0
    for sec in data['sections']:
        n = sum(len(v['w']) for v in sec['verses'])
        first_i = idx
        last_i = idx + n - 1
        sec['start'] = round(max(0.0, start_r[first_i] - PRE_FIRST_WORD_PAD), 2)
        sec['end'] = end_r[last_i]
        idx += n

    stats = {
        'nudges': nudges,
        'weak_count': weak_count,
        'interp_count': interp_count,
        'start_r': start_r,
        'end_r': end_r,
    }
    return stats


def main():
    if len(sys.argv) != 4:
        print("usage: align.py <text.json> <captions.json3> <output.json>", file=sys.stderr)
        sys.exit(1)
    text_path, cap_path, out_path = sys.argv[1], sys.argv[2], sys.argv[3]

    with open(text_path, encoding='utf-8') as f:
        data = json.load(f)
    with open(cap_path, encoding='utf-8') as f:
        cap = json.load(f)

    flat = []
    for sec in data['sections']:
        for verse in sec['verses']:
            for w in verse['w']:
                flat.append({'d': w['d']})

    tokens = extract_tokens(cap)
    anchor_time, anchor_cost = align(flat, tokens)
    apply_reviewed_anchors(data, anchor_time)
    cap_dur = caption_track_duration(cap)

    stats = build_output(data, flat, anchor_time, anchor_cost, cap_dur)

    N = len(flat)
    strong = sum(1 for c in anchor_cost if c is not None and c <= STRONG_THRESHOLD)
    print(
        f"[align] words={N} tokens={len(tokens)} strong={strong} "
        f"weak={stats['weak_count']} interpolated={stats['interp_count']} "
        f"start_nudges={stats['nudges']}",
        file=sys.stderr,
    )

    with open(out_path, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=1)


if __name__ == '__main__':
    main()
