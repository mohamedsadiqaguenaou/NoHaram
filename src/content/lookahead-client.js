// Content-script side of the video look-ahead: connects to src/content/mse-hook.js in the page,
// and loads the look-ahead itself (lookahead.js, with mediabunny) only once the page streams video.
// Until it is loaded, the pieces the page appends are queued.

const HELLO = 'noharam-mse-hello';
const READY = 'noharam-mse-ready';
const MAX_QUEUED = 64 << 20;

/**
 * @param host.load     () => Promise<boolean>  inject lookahead.js into this frame
 * @param host.enabled  () => look-ahead is switched on for this page
 * @param host.module   the look-ahead's host (see lookahead.js create)
 */
export function createLookaheadClient(host) {
  let port = null;
  let mod = null;
  let loading = false;
  let failed = false;
  let queue = [];
  let queued = 0;
  const seen = new Set(); // MediaSource URLs the page created video buffers for
  let on = null; // null until the settings are known: queue, but do not load anything yet

  function connect() {
    const ch = new MessageChannel();
    port?.close();
    port = ch.port1;
    port.onmessage = (e) => onPage(e.data);
    window.postMessage(HELLO, '*', [ch.port2]);
    if (on !== null) port.postMessage({ t: 'enable', on });
  }

  const onWindow = (e) => {
    if (e.source === window && e.data === READY) connect();
  };
  window.addEventListener('message', onWindow);
  connect();

  function onPage(msg) {
    if (!msg || on === false) return;
    if (msg.t === 'sb' && msg.url) {
      seen.add(msg.url);
      host.module.changed(msg.url);
    }
    if (mod) return mod.message(msg);
    if (failed) return;
    queue.push(msg);
    queued += msg.data?.byteLength ?? 0;
    if (queued > MAX_QUEUED) {
      // The module never came: give up on the look-ahead for this page.
      failed = true;
      queue = [];
      for (const url of seen) host.module.changed(url);
    }
    if (on && !loading) load();
  }

  async function load() {
    loading = true;
    let ok = false;
    try {
      ok = (await host.load()) && !!globalThis.__noharamLookahead;
    } catch {}
    loading = false;
    if (!on) return;
    if (!ok) {
      failed = true;
      queue = [];
      for (const url of seen) host.module.changed(url);
      return;
    }
    mod = globalThis.__noharamLookahead.create(host.module);
    for (const msg of queue) mod.message(msg);
    queue = [];
    queued = 0;
  }

  /** The page stops (or starts again) copying its video for the look-ahead. */
  function setEnabled(value) {
    if (value === on) return;
    on = value;
    port?.postMessage({ t: 'enable', on: value });
    if (value && queue.length && !mod && !loading && !failed) load();
    if (!value) {
      mod?.stop();
      mod = null;
      queue = [];
      queued = 0;
      failed = false;
      for (const url of seen) host.module.changed(url);
      seen.clear();
    }
  }

  /** 'none' (not streamed through the page, or look-ahead off), 'starting', 'ready' or 'failed'. */
  function status(url) {
    if (on === false || !url || !seen.has(url)) return 'none';
    if (failed) return 'failed';
    return mod ? (mod.status(url) === 'none' ? 'starting' : mod.status(url)) : 'starting';
  }

  return {
    status,
    setEnabled,
    decision: (url, t0, t1) => mod?.decision(url, t0, t1) ?? { covered: false, nudity: false, whole: false, boxes: [] },
    ahead: (url, t) => mod?.ahead(url, t) ?? 0,
    stats: () => mod?.stats() ?? null,
    redecide: () => mod?.redecide(),
    forget: (url) => {
      seen.delete(url);
      mod?.forget(url);
    },
    stop() {
      setEnabled(false);
      window.removeEventListener('message', onWindow);
      port?.close();
      port = null;
    },
  };
}
