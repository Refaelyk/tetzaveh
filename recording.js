// recording.js — the reader's recording as a file chosen on this device.
// It is kept in this browser's own storage (IndexedDB) and played from there;
// it is never uploaded, and the site itself does not contain it.

const DB = 'tetzaveh', STORE = 'files', KEY = 'recording';

function run(mode, work) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result, tx = db.transaction(STORE, mode);
      const req = work(tx.objectStore(STORE));
      tx.oncomplete = () => { db.close(); resolve(req.result); };
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

// .mp4 from a phone or computer may be labelled as video, or not at all.
const audioType = (file) => (/mp4|m4a|quicktime/.test(file.type + file.name) || !file.type ? 'audio/mp4' : file.type);

export const toBlob = (file) => file.arrayBuffer().then((data) => new Blob([data], { type: audioType(file) }));

export async function saveRecording(blob) {
  const data = await blob.arrayBuffer();
  await run('readwrite', (s) => s.put({ data, type: blob.type }, KEY));
  navigator.storage?.persist?.().catch(() => {}); // ask the browser not to clear it
}

export async function loadRecording() {
  const r = await run('readonly', (s) => s.get(KEY));
  return r?.data ? new Blob([r.data], { type: r.type }) : null;
}

export const removeRecording = () => run('readwrite', (s) => s.delete(KEY));

const LOAD_TIMEOUT_MS = 15000;
const TICK_MS = 15; // a timer, not animation frames: those stop when the page isn't drawn

/** Same interface as createPlayer() in player.js, for a local audio file. */
export function createFilePlayer(url) {
  const audio = new Audio();
  audio.preload = 'auto';
  let session = 0, timer = 0, settle = null;

  const ready = new Promise((resolve, reject) => {
    audio.onloadedmetadata = () => resolve();
    audio.onerror = () => reject(new Error('bad-file'));
    setTimeout(() => reject(new Error('load-timeout')), LOAD_TIMEOUT_MS);
  });
  ready.catch(() => {});
  audio.src = url;

  // Ends the current range, whoever asked for it.
  function finish(result) {
    session += 1;
    clearTimeout(timer);
    audio.pause();
    const done = settle; settle = null;
    done?.(result);
  }

  function playRange(t0, t1, { rate = 1, onTime } = {}) {
    finish({ status: 'stopped' });
    const mine = session;
    return new Promise((resolve) => {
      settle = resolve;
      ready.then(() => {
        if (mine !== session) return;
        audio.playbackRate = rate;
        audio.currentTime = t0;
        return audio.play().then(() => {
          const tick = () => {
            if (mine !== session) return;
            const t = audio.currentTime;
            if (t >= t1 - 0.03 || audio.ended) { finish({ status: 'done' }); return; }
            if (audio.paused) { finish({ status: 'paused', message: 'ההשמעה הופסקה. אפשר ללחוץ שוב כדי להתחיל את הקטע מחדש.' }); return; }
            if (!audio.seeking) onTime?.(t, { stalled: false });
            timer = setTimeout(tick, TICK_MS);
          };
          tick();
        });
      }).catch((e) => {
        if (mine !== session) return;
        finish({ status: 'error', message: e?.name === 'NotAllowedError' ? 'הדפדפן עצר את ההשמעה. אפשר ללחוץ שוב.' : 'לא הצלחתי לנגן את ההקלטה מהקובץ.' });
      });
    });
  }

  const setRate = (rate) => { audio.playbackRate = rate; };

  return { ready, playRange, setRate, stop: () => finish({ status: 'stopped' }), duration: () => audio.duration };
}
