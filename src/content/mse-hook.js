// Runs in the page's own JavaScript world (manifest "world": "MAIN"), before the page's scripts.
// Players such as YouTube's feed their video to the browser in pieces through Media Source
// Extensions. This copies each video piece, after the player's call succeeded, and hands the copy
// to NoHaram's content script (src/content/lookahead.js), which reads and checks the frames before
// they are shown. The player's own calls are passed on unchanged.
//
// It has no access to the extension: it only talks to the content script over a MessageChannel,
// whose port the content script sends with a window message (either side may load first).
(() => {
  const KEY = '__noharamMse';
  if (window[KEY] || typeof MediaSource === 'undefined' || typeof SourceBuffer === 'undefined') return;
  window[KEY] = true;

  const HELLO = 'noharam-mse-hello'; // content script -> page: here is a port
  const READY = 'noharam-mse-ready'; // page -> content script: send me a port
  const MAX_QUEUED = 32 << 20; // bytes kept while no content script listens yet

  let port = null;
  let enabled = true;
  let queue = [];
  let queued = 0;
  let nextId = 0;
  const urls = new WeakMap(); // MediaSource -> blob URL
  const ids = new WeakMap(); // video SourceBuffer -> id
  const live = new Map(); // id -> { url, mime, init }: resent when the content script (re)connects or is switched on

  /** The start of a stream (MP4 ftyp/moov, WebM EBML header): needed to read anything after it. */
  function isInit(b, mime) {
    if (b.length < 8) return false;
    if (/webm/i.test(mime)) return b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
    const box = String.fromCharCode(b[4], b[5], b[6], b[7]);
    return box === 'ftyp' || box === 'moov';
  }

  function replay() {
    for (const [id, s] of live) {
      port.postMessage({ t: 'sb', id, url: s.url, mime: s.mime });
      if (s.init) port.postMessage({ t: 'data', id, data: s.init.slice().buffer, offset: 0 });
    }
  }

  function send(msg, transfer) {
    if (!enabled) return;
    if (port) return port.postMessage(msg, transfer ?? []);
    queue.push([msg, transfer]);
    queued += msg.data?.byteLength ?? 0;
    // Too much waiting: drop it all. The content script then sees a gap and keeps the video blurred.
    if (queued > MAX_QUEUED) {
      queue = [];
      queued = 0;
    }
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window || e.data !== HELLO || !e.ports[0]) return;
    port?.close();
    port = e.ports[0];
    port.onmessage = (m) => {
      if (m.data?.t !== 'enable') return;
      const was = enabled;
      enabled = !!m.data.on;
      if (enabled && !was) replay();
    };
    if (queued) for (const [msg, transfer] of queue) port.postMessage(msg, transfer ?? []);
    else replay(); // a new copy of the content script: start it from each stream's beginning
    queue = [];
    queued = 0;
  });
  window.postMessage(READY, '*');

  const wrap = (proto, name, make) => {
    const orig = proto?.[name];
    if (typeof orig !== 'function') return;
    const fn = make(orig);
    Object.defineProperty(fn, 'name', { value: name });
    Object.defineProperty(fn, 'length', { value: orig.length });
    proto[name] = fn;
  };
  const guard = (f) => {
    try {
      f();
    } catch {
      // never let a copy disturb the player
    }
  };

  wrap(URL, 'createObjectURL', (orig) =>
    function (obj) {
      const url = orig.call(this, obj);
      if (obj instanceof MediaSource) urls.set(obj, url);
      return url;
    },
  );

  for (const MS of [window.MediaSource, window.ManagedMediaSource]) {
    wrap(MS?.prototype, 'addSourceBuffer', (orig) =>
      function (mime) {
        const sb = orig.call(this, mime);
        guard(() => {
          if (!/^\s*video\//i.test(String(mime))) return;
          const id = ++nextId;
          ids.set(sb, id);
          live.set(id, { url: urls.get(this) ?? '', mime: String(mime), init: null });
          if (live.size > 64) live.delete(live.keys().next().value);
          send({ t: 'sb', id, url: urls.get(this) ?? '', mime: String(mime) });
        });
        return sb;
      },
    );
  }

  wrap(SourceBuffer.prototype, 'appendBuffer', (orig) =>
    function (data) {
      const r = orig.call(this, data); // throws (and nothing is copied) if the player's call fails
      guard(() => {
        const id = ids.get(this);
        if (!id) return;
        const view = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
        const s = live.get(id);
        if (s && view.byteLength < (1 << 20) && isInit(view, s.mime)) s.init = view.slice();
        if (!enabled) return;
        const copy = view.slice();
        send({ t: 'data', id, data: copy.buffer, offset: this.timestampOffset }, [copy.buffer]);
      });
      return r;
    },
  );

  wrap(SourceBuffer.prototype, 'abort', (orig) =>
    function () {
      const r = orig.call(this);
      guard(() => ids.has(this) && send({ t: 'reset', id: ids.get(this) }));
      return r;
    },
  );

  wrap(SourceBuffer.prototype, 'changeType', (orig) =>
    function (mime) {
      const r = orig.call(this, mime);
      guard(() => {
        if (!ids.has(this)) return;
        const s = live.get(ids.get(this));
        if (s) s.mime = String(mime);
        send({ t: 'type', id: ids.get(this), mime: String(mime) });
      });
      return r;
    },
  );
})();
