// player.js — a small, swappable wrapper around the official YouTube IFrame
// Player API. The only way the app ever touches YouTube audio: never
// downloaded, never re-hosted. The real teacher reading is one YouTube
// video; we only ever seek inside it.
//
// Interface (also satisfiable by a fake, for tests that don't want a real
// network/player):
//   ready: Promise<void>                — resolves once the player can seek/play
//   playRange(t0, t1, {rate, onTime}) -> Promise<{status, message?}>
//       status: 'done' | 'stopped' | 'paused' | 'error' | 'offline'
//       Never rejects — callers branch on `status` instead of try/catch,
//       because "the user paused the YouTube player" is not a bug.
//   setRate(rate): void                 — change the speed, also while playing
//   stop(): void                        — pause and cancel any pending range

const IFRAME_API_SRC = 'https://www.youtube.com/iframe_api';
const STALL_MESSAGE_MS = 2500;   // time with no progress before we say "buffering/ad"
const STALL_TIMEOUT_MS = 45000;  // time with no progress before we give up

const READY_TIMEOUT_MS = 15000;  // no answer from the embedded player

let apiPromise = null;

function loadIframeApi() {
  if (window.YT && window.YT.Player) return Promise.resolve(window.YT);
  if (apiPromise) return apiPromise;
  apiPromise = new Promise((resolve, reject) => {
    const prevCb = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prevCb === 'function') prevCb();
      resolve(window.YT);
    };
    const tag = document.createElement('script');
    tag.src = IFRAME_API_SRC;
    tag.onerror = () => { apiPromise = null; reject(new Error('iframe-api-load-failed')); };
    document.head.appendChild(tag);
    setTimeout(() => {
      if (!(window.YT && window.YT.Player)) reject(new Error('iframe-api-timeout'));
    }, 20000);
  });
  return apiPromise;
}

const ERROR_MESSAGES = {
  2: 'יש בעיה בפנייה לסרטון. אפשר לרענן את הדף ולנסות שוב.',
  5: 'הדפדפן לא הצליח לנגן את הסרטון הזה.',
  100: 'הסרטון לא נמצא. ייתכן שהוסר מיוטיוב.',
  101: 'בעל הסרטון לא מאפשר להשמיע אותו כאן.',
  150: 'בעל הסרטון לא מאפשר להשמיע אותו כאן.',
};

/**
 * Create (or re-create) a YouTube player inside `container`.
 * @param {HTMLElement} container - empty element the iframe will fill
 * @param {string} videoId
 * @returns {{ready: Promise<void>, playRange: Function, stop: Function}}
 */
export function createPlayer(container, videoId) {
  let yt = null;
  let player = null;
  let rafId = null;
  let weInitiatedPause = false;
  let session = 0; // bumped on every playRange / stop, to invalidate stale rAF loops

  const state = { PLAYING: 1, PAUSED: 2, BUFFERING: 3, ENDED: 0, CUED: 5, UNSTARTED: -1 };

  let cleanup = () => {};
  let pendingResolve = null; // current playRange's resolve fn (idempotent-guarded)

  function finish(mySession, result) {
    if (mySession !== session) return; // a newer call already took over
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    cleanup();
    if (pendingResolve) { const r = pendingResolve; pendingResolve = null; r(result); }
  }

  const ready = (async () => {
    if (!navigator.onLine) throw Object.assign(new Error('offline'), { status: 'offline' });
    yt = await loadIframeApi();
    await new Promise((resolve, reject) => {
      // a blocked or filtered YouTube never reports ready, nor an error
      setTimeout(() => reject(new Error('yt-ready-timeout')), READY_TIMEOUT_MS);
      player = new yt.Player(container, {
        videoId,
        playerVars: {
          playsinline: 1,
          rel: 0,
          origin: location.origin,
          modestbranding: 1,
        },
        events: {
          onReady: () => resolve(),
          onError: (e) => {
            // surface later errors through the active playRange, if any
            const code = e?.data;
            finish(session, { status: 'error', message: ERROR_MESSAGES[code] || 'שגיאה בנגן. אפשר לנסות שוב.' });
            reject(new Error('yt-error-' + code));
          },
          onStateChange: (e) => {
            if (e.data === state.PLAYING && pendingResolve) weInitiatedPause = false;
            if (e.data === state.PAUSED && !weInitiatedPause && pendingResolve) {
              finish(session, { status: 'paused', message: 'הנגן הושהה. אפשר ללחוץ שוב כדי להתחיל את הקטע מחדש.' });
            }
          },
        },
      });
    });
  })();

  // YouTube plays at quarter steps only
  let rate = 1;
  function setRate(wanted) {
    rate = Math.min(2, Math.max(0.5, Math.round(wanted * 4) / 4));
    try { player?.setPlaybackRate(rate); } catch { /* not ready: set when it plays */ }
  }

  function playRange(t0, t1, opts = {}) {
    const { onTime } = opts;
    rate = opts.rate ?? 1;
    // settle whatever the previous call was waiting on before superseding it
    if (pendingResolve) { const r = pendingResolve; pendingResolve = null; cleanup(); r({ status: 'stopped' }); }
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    session += 1;
    const mySession = session;
    weInitiatedPause = true; // ignore pause events until this range really plays

    return new Promise((resolve) => {
      pendingResolve = resolve;

      ready.then(() => {
        if (mySession !== session) return;
        if (!navigator.onLine) { finish(mySession, { status: 'offline', message: 'אין חיבור לאינטרנט כרגע.' }); return; }

        try {
          setRate(rate);
          player.seekTo(t0, true);
          player.playVideo();
        } catch {
          finish(mySession, { status: 'error', message: 'שגיאה בהפעלת הנגן.' });
          return;
        }

        let lastRaw = t0;
        let lastRawWallMs = performance.now();
        const startWallMs = performance.now();
        let landed = false; // right after a seek the player may still report the old position

        const onOffline = () => finish(mySession, { status: 'offline', message: 'החיבור לאינטרנט התנתק.' });
        window.addEventListener('offline', onOffline, { once: true });
        cleanup = () => window.removeEventListener('offline', onOffline);

        const tick = () => {
          if (mySession !== session) return;
          let raw;
          try { raw = player.getCurrentTime(); } catch { raw = lastRaw; }
          const nowMs = performance.now();
          if (!landed) {
            landed = raw >= t0 - 1 && raw <= t0 + 1.5 && player.getPlayerState?.() === state.PLAYING;
            if (!landed) {
              const waited = nowMs - startWallMs;
              if (waited > STALL_TIMEOUT_MS) { finish(mySession, { status: 'error', message: 'הנגן לא התחיל. אפשר לנסות שוב.' }); return; }
              if (waited > STALL_MESSAGE_MS) onTime?.(t0, { stalled: true, message: 'אם הקריאה לא מתחילה, לחץ פעם אחת על ▶ בתוך הסרטון.' });
              rafId = requestAnimationFrame(tick);
              return;
            }
            lastRaw = raw; lastRawWallMs = nowMs;
          }
          if (Math.abs(raw - lastRaw) > 0.01) {
            lastRaw = raw;
            lastRawWallMs = nowMs;
          }
          const stalledMs = nowMs - lastRawWallMs;
          let playerState = -99;
          try { playerState = player.getPlayerState(); } catch {}

          if (playerState === state.PLAYING || playerState === state.BUFFERING) {
            if (stalledMs > STALL_TIMEOUT_MS) {
              finish(mySession, { status: 'error', message: 'הנגן נתקע. אפשר לרענן את הדף ולנסות שוב.' });
              return;
            }
            if (stalledMs > STALL_MESSAGE_MS && onTime) {
              onTime(lastRaw, { stalled: true, message: playerState === state.BUFFERING ? 'הסרטון נטען…' : 'יש כנראה פרסומת — ממתינים שתיגמר…' });
            } else if (onTime) {
              const interpolated = lastRaw + (stalledMs / 1000) * (rate || 1);
              onTime(Math.min(interpolated, t1), { stalled: false });
            }
          }

          // stop on the estimated position, so the next word isn't heard
          const est = playerState === state.PLAYING ? lastRaw + Math.min(stalledMs / 1000, 0.5) * rate : lastRaw;
          if (est >= t1 - 0.03) {
            weInitiatedPause = true;
            try { player.pauseVideo(); } catch {}
            finish(mySession, { status: 'done' });
            return;
          }

          rafId = requestAnimationFrame(tick);
        };
        rafId = requestAnimationFrame(tick);
      }).catch(() => {
        finish(mySession, { status: 'error', message: 'לא ניתן היה לטעון את נגן היוטיוב. אפשר לבדוק את החיבור לאינטרנט.' });
      });
    });
  }

  function stop() {
    session += 1;
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    weInitiatedPause = true;
    try { player && player.pauseVideo(); } catch {}
    if (pendingResolve) { const r = pendingResolve; pendingResolve = null; cleanup(); r({ status: 'stopped' }); }
  }

  return { ready: ready.then(() => {}, () => { throw new Error('player-not-ready'); }), playRange, setRate, stop };
}
