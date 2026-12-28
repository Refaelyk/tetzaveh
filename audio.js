// audio.js — turns recordings into plain 16 kHz mono samples for compare.js.
import { RATE } from './compare.js';

let context = null;
// Phones only let a page make sound after a tap, so taps call this.
export function audioContext() {
  context ||= new (window.AudioContext || window.webkitAudioContext)();
  if (context.state !== 'running') context.resume().catch(() => {});
  return context;
}

async function toMono(buffer) {
  const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(buffer.duration * RATE)), RATE);
  const src = off.createBufferSource();
  src.buffer = buffer; src.connect(off.destination); src.start();
  return (await off.startRendering()).getChannelData(0);
}

export const decode = async (arrayBuffer) => toMono(await audioContext().decodeAudioData(arrayBuffer));

// ---------- one passage out of the reader's long recording ----------
// Decoding all 22 minutes would take hundreds of megabytes on a phone, so only
// the AAC packets of the passage are cut out of the file and decoded.

function boxes(view, start, end) {
  const out = [];
  while (start + 8 <= end) {
    let size = view.getUint32(start), head = 8;
    const type = String.fromCharCode(...[4, 5, 6, 7].map((i) => view.getUint8(start + i)));
    if (size === 1) { size = Number(view.getBigUint64(start + 8)); head = 16; }
    if (size === 0) size = end - start;
    if (size < head) break;
    out.push({ type, start: start + head, end: Math.min(end, start + size) });
    start += size;
  }
  return out;
}

// Where every AAC packet of an .mp4/.m4a file is, or null if it isn't one.
export function readMp4(data) {
  const v = new DataView(data);
  const inside = (box, ...path) => path.reduce((b, type) => b && boxes(v, b.start, b.end).find((x) => x.type === type), box);
  const moov = inside({ start: 0, end: data.byteLength }, 'moov');
  if (!moov) return null;
  for (const trak of boxes(v, moov.start, moov.end).filter((b) => b.type === 'trak')) {
    const stbl = inside(trak, 'mdia', 'minf', 'stbl');
    const box = (type) => stbl && inside(stbl, type);
    const stsd = box('stsd'), stsz = box('stsz'), stsc = box('stsc'), stco = box('stco'), co64 = box('co64');
    if (!stsd || !stsz || !stsc || !(stco || co64)) continue;
    const entry = boxes(v, stsd.start + 8, stsd.end)[0];
    if (entry?.type !== 'mp4a') continue;
    const esds = boxes(v, entry.start + 28, entry.end).find((b) => b.type === 'esds');
    if (!esds) continue;
    // AudioSpecificConfig: descriptor 5, after a length of 1 to 4 bytes
    let p = esds.start + 4, config = 0;
    while (p < esds.end && !config) {
      const tag = v.getUint8(p++);
      let len = 0, c;
      do { c = v.getUint8(p++); len = (len << 7) | (c & 127); } while (c & 128);
      if (tag === 3) p += 3; else if (tag === 4) p += 13; else if (tag === 5) config = v.getUint16(p); else p += len;
    }
    const profile = config >> 11, freq = (config >> 7) & 15, channels = (config >> 3) & 15;
    const rate = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000][freq];
    if (profile !== 2 || !rate || !channels) continue;
    const fixed = v.getUint32(stsz.start + 4), count = v.getUint32(stsz.start + 8);
    const table = stco || co64, chunkCount = v.getUint32(table.start + 4), runs = v.getUint32(stsc.start + 4);
    const offsets = new Float64Array(count), sizes = new Uint32Array(count);
    let i = 0;
    for (let chunk = 1, run = 0; chunk <= chunkCount && i < count; chunk++) {
      while (run + 1 < runs && v.getUint32(stsc.start + 8 + (run + 1) * 12) <= chunk) run++;
      let at = stco ? v.getUint32(stco.start + 8 + (chunk - 1) * 4) : Number(v.getBigUint64(co64.start + 8 + (chunk - 1) * 8));
      for (let k = v.getUint32(stsc.start + 8 + run * 12 + 4); k > 0 && i < count; k--, i++) {
        sizes[i] = fixed || v.getUint32(stsz.start + 12 + i * 4); offsets[i] = at; at += sizes[i];
      }
    }
    if (i === count) return { data, offsets, sizes, count, freq, channels, seconds: 1024 / rate };
  }
  return null;
}

// Packets a..b as a stand-alone AAC (ADTS) file.
export function cutAac(mp4, a, b) {
  let total = 0;
  for (let i = a; i < b; i++) total += mp4.sizes[i] + 7;
  const out = new Uint8Array(total);
  for (let i = a, p = 0; i < b; i++) {
    const n = mp4.sizes[i] + 7;
    out.set([0xff, 0xf1, 0x40 | (mp4.freq << 2) | (mp4.channels >> 2), ((mp4.channels & 3) << 6) | (n >> 11), (n >> 3) & 255, ((n & 7) << 5) | 31, 0xfc], p);
    out.set(new Uint8Array(mp4.data, mp4.offsets[i], mp4.sizes[i]), p + 7);
    p += n;
  }
  return out.buffer;
}

// A function (t0, t1) -> samples of the recording between these seconds.
export function openReference(blob) {
  let file = null;
  const load = async () => {
    const data = await blob.arrayBuffer();
    let mp4 = null;
    try { mp4 = readMp4(data); } catch { /* not a file we can cut */ }
    if (mp4) return { mp4 };
    const off = new OfflineAudioContext(1, 1, RATE); // decodes straight to 16 kHz
    return { all: await toMono(await off.decodeAudioData(data)) };
  };
  return async (t0, t1) => {
    const { mp4, all } = await (file ||= load().catch((e) => { file = null; throw e; }));
    if (all) return all.slice(Math.round(t0 * RATE), Math.round(t1 * RATE));
    const a = Math.max(0, Math.floor(t0 / mp4.seconds) - 2), b = Math.min(mp4.count, Math.ceil(t1 / mp4.seconds) + 2);
    const pcm = await decode(cutAac(mp4, a, b)), from = Math.round((t0 - a * mp4.seconds) * RATE);
    return pcm.slice(from, from + Math.round((t1 - t0) * RATE));
  };
}
