// check-worker.js — runs the sound comparison off the page's main thread.
import { analyse } from './compare.js';

onmessage = ({ data: { id, ref, me, words } }) => {
  try { postMessage({ id, result: analyse(ref, me, words) }); }
  catch (e) { postMessage({ id, result: { error: 'failed', detail: String(e) } }); }
};
