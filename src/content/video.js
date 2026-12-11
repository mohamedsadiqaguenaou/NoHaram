// Videos. While a <video> plays on screen, about one frame a second is read from it and checked
// by the same engine as pictures (frames are never cached: each one is different).
//   - People of a selected gender: only their bodies (or faces, when no body was found) are
//     blurred, by boxes drawn over the video.
//   - The frame matches but no box explains it: the whole video is blurred until a frame no
//     longer matches.
//   - Nudity: the whole video is blurred heavily while its frames show nudity, and shown again
//     (with the rules above) once they no longer do.
//   - Frames that cannot be read (cross-origin video without CORS, DRM) count as "could not be
//     scanned", like images that could not be downloaded.
// The page's context menu can show or blur a video, like an image.
//
// Look-ahead (setting videoLookahead, on by default): for videos the page streams through Media
// Source Extensions (YouTube and most players), frames are checked before they are shown, from the
// data the player loads ahead (src/content/lookahead.js). The blur then follows each painted frame,
// and any moment not checked yet stays blurred. Other videos use the once-a-second check above.
import { decideFrame } from '../shared/policy.js';
import { createLookaheadClient } from './lookahead-client.js';
import { ATTR, BLOCKED, CLEAN, EXPLICIT, FAILED, PENDING, REVEALED, SKIPPED } from './states.js';

const SAMPLE_MS = 1000; // at most one frame a second per video
const MAX_SAMPLE_MS = 2500; // ... and at least one every 2.5 s, however slow the engine
const ANSWER_TIMEOUT_MS = 20000; // an answer lost on the way (e.g. the service worker restarted)
const FRAME_SIDE = 512; // longest side of the frame sent to the engine
// Boxes grow to absorb movement until the next frame (and, for faces, to cover hair and chin).
// Fractions of the box's width (side) and height (top, bottom).
const PAD = {
  face: { side: 0.45, top: 0.7, bottom: 0.5 },
  body: { side: 0.12, top: 0.06, bottom: 0.04 },
};
const LAYER_TAG = 'noharam-layer';
const EVENTS = ['loadstart', 'emptied', 'loadeddata', 'seeking', 'seeked', 'play', 'playing', 'pause', 'timeupdate'];
// Look-ahead: the blur shown with a frame covers this window around it, so a decision is already in
// place when the next frames are painted (the frame callback can come a frame late).
const BEHIND = 0.05;
const GUARD = 0.25;
const LA_START_MS = 8000; // a stream whose reading never starts falls back to the live check
// A playing video still unchecked after this long gets no data for this place (e.g. after seeking
// back into a stretch the player already held): the live check takes over until the look-ahead
// covers the playhead again.
const LA_STUCK_MS = 4000;

/**
 * @param host.post          send a message to the background
 * @param host.canScan       () => true while frames may be sent (settings known, extension alive)
 * @param host.active        () => true while the filter is on for this page
 * @param host.settings      () => current settings
 * @param host.sel           () => current selection (policy.selectionOf)
 * @param host.statsChanged  () => the badge counts may have changed
 * @param host.ready         () => true once the settings are known
 * @param host.loadLookahead () => Promise<boolean>  load lookahead.js into this frame
 */
export function createVideoFilter(host) {
  const recs = new Map(); // <video> -> record
  const pending = new Map(); // request id -> { rec, source, sentAt }
  const streams = new WeakMap(); // MediaStream -> id (srcObject has no URL)
  let seq = 0;
  let canvas = null;
  let layer = null;
  let shadow = null;
  let raf = 0;
  let stopped = false;

  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const rec = recs.get(e.target);
        if (!rec) continue;
        rec.visible = e.isIntersecting;
        if (rec.visible) schedule(rec, 0);
      }
      draw();
    },
    { rootMargin: '200px 0px 200px 0px' },
  );

  const onVisibility = () => {
    if (!document.hidden) for (const rec of recs.values()) schedule(rec, 0);
  };
  const onFullscreen = () => {
    if (layer) mountLayer();
    for (const rec of recs.values()) if (rec.result) apply(rec);
    draw();
  };
  document.addEventListener('visibilitychange', onVisibility);
  document.addEventListener('fullscreenchange', onFullscreen);

  const la = createLookaheadClient({
    load: host.loadLookahead,
    module: {
      analyze,
      element: (url) => {
        let best = null;
        for (const rec of recs.values()) if (rec.source === url && rec.el.isConnected && (!best || rec.visible)) best = rec.el;
        return best;
      },
      canScan: host.canScan,
      sel: host.sel,
      changed: (url) => {
        for (const rec of recs.values()) if (rec.source === url) schedule(rec, 0);
      },
    },
  });

  // ---------------------------------------------------------------- records

  function track(el) {
    if (stopped || recs.has(el)) return;
    const rec = {
      el,
      source: '',
      state: '',
      result: null,
      manual: false,
      unreadable: false,
      visible: false,
      inflight: false,
      again: false, // a frame was asked for while one was on its way
      unseen: false, // it played while nothing was checked (off screen, tab hidden)
      timer: 0,
      interval: SAMPLE_MS,
      fit: 'contain',
      boxes: [],
      prevBoxes: [],
      divs: [],
      laSince: 0, // when the look-ahead was first waited for
      uncoveredSince: 0, // since when the frame on screen has not been checked ahead
      laStuck: false, // the live check stands in for the look-ahead (see LA_STUCK_MS)
      vfc: 0, // pending requestVideoFrameCallback
    };
    recs.set(el, rec);
    for (const type of EVENTS) el.addEventListener(type, onEvent);
    io.observe(el);
    checkSource(rec, true);
  }

  function untrack(rec) {
    clearTimeout(rec.timer);
    unwatch(rec);
    for (const type of EVENTS) rec.el.removeEventListener(type, onEvent);
    io.unobserve(rec.el);
    for (const d of rec.divs) d.remove();
    rec.divs = [];
    recs.delete(rec.el);
  }

  function scan(root) {
    for (const el of root.querySelectorAll('video')) track(el);
  }

  function forget(node) {
    const els = node.tagName === 'VIDEO' ? [node] : node.getElementsByTagName?.('video') ?? [];
    for (const el of els) {
      const rec = recs.get(el);
      if (rec && !el.isConnected) untrack(rec);
    }
  }

  function setState(rec, state) {
    if (rec.state === state) return;
    rec.state = state;
    rec.el.setAttribute(ATTR, state);
    host.statsChanged();
  }

  function sourceOf(el) {
    if (el.srcObject) {
      if (!streams.has(el.srcObject)) streams.set(el.srcObject, `stream:${++seq}`);
      return streams.get(el.srcObject);
    }
    return el.currentSrc || el.src || '';
  }

  /** A new source starts from scratch: unscanned, and nothing it was decided for the old one. */
  function checkSource(rec, initial = false) {
    const source = sourceOf(rec.el);
    if (!initial && source === rec.source) return;
    const old = rec.source;
    rec.source = source;
    rec.laSince = 0;
    rec.uncoveredSince = 0;
    rec.laStuck = false;
    if (old && ![...recs.values()].some((r) => r !== rec && r.source === old)) la.forget(old);
    // A previous copy of this script saw nudity: it stays hidden until a frame is checked.
    const nude = initial && rec.el.getAttribute(ATTR) === EXPLICIT;
    rec.result = null;
    rec.manual = false;
    rec.unreadable = false;
    rec.unseen = false;
    rec.boxes = [];
    rec.prevBoxes = [];
    if (nude) setState(rec, EXPLICIT);
    else if (!source && !rec.el.poster) setState(rec, SKIPPED); // nothing to show yet
    else setState(rec, PENDING);
    draw();
    schedule(rec, 0);
  }

  function onEvent(e) {
    const rec = recs.get(e.currentTarget);
    if (!rec) return;
    checkSource(rec);
    // timeupdate and seeking only matter to the look-ahead (the live check keeps its own pace).
    if ((e.type === 'timeupdate' || e.type === 'seeking') && !lookahead(rec)) return;
    if (e.type !== 'loadstart' && e.type !== 'emptied') schedule(rec, 0);
  }

  // ---------------------------------------------------------------- sampling

  function schedule(rec, delay) {
    if (stopped) return;
    clearTimeout(rec.timer);
    rec.timer = setTimeout(() => sample(rec), delay);
  }

  function sample(rec) {
    rec.timer = 0;
    const el = rec.el;
    if (!el.isConnected || rec.manual || rec.unreadable || rec.state === REVEALED || !rec.source) return;
    if (lookahead(rec)) {
      laApply(rec, el.currentTime);
      watch(rec);
      return;
    }
    unwatch(rec);
    if (rec.inflight) {
      rec.again = true;
      return;
    }
    if (!host.canScan() || !rec.visible || document.hidden) {
      if (!el.paused) rec.unseen = true; // checked again as soon as it can be
      return;
    }
    if (el.readyState < 2 || !el.videoWidth) return; // its loadeddata event brings it back
    const r = el.getBoundingClientRect();
    const min = host.settings().minSize;
    if (r.width < min || r.height < min) return;
    if (el.mediaKeys) return fail(rec); // DRM: the page only ever gets black frames

    let dataUrl;
    try {
      dataUrl = frameDataUrl(el);
    } catch {
      return fail(rec); // cross-origin video without CORS: its pixels are off limits
    }
    // It kept playing while nobody looked: what is on screen now was never checked.
    if (rec.unseen && rec.state === CLEAN) {
      setState(rec, PENDING);
      draw();
    }
    rec.unseen = false;
    rec.inflight = true;
    rec.again = false;
    const id = ++seq;
    const sentAt = performance.now();
    pending.set(id, { rec, source: rec.source, sentAt });
    setTimeout(() => lost(id), ANSWER_TIMEOUT_MS);
    host.post({ t: 'frame', id, dataUrl, sel: host.sel() });
  }

  function frameDataUrl(el) {
    const scale = Math.min(1, FRAME_SIDE / Math.max(el.videoWidth, el.videoHeight));
    canvas ??= document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(el.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(el.videoHeight * scale));
    canvas.getContext('2d').drawImage(el, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.85); // throws SecurityError if the canvas is tainted
  }

  function fail(rec) {
    rec.unreadable = true;
    rec.boxes = [];
    rec.prevBoxes = [];
    setState(rec, FAILED);
    draw();
  }

  function lost(id) {
    const req = pending.get(id);
    if (!req) return;
    pending.delete(id);
    if (req.resolve) return req.resolve({ error: 'timeout' });
    req.rec.inflight = false;
    schedule(req.rec, 0);
  }

  /** One frame for the look-ahead: resolves with the engine's answer. */
  function analyze(dataUrl) {
    return new Promise((resolve) => {
      if (stopped) return resolve({ error: 'stopped' });
      const id = ++seq;
      pending.set(id, { resolve });
      setTimeout(() => lost(id), ANSWER_TIMEOUT_MS);
      host.post({ t: 'frame', id, dataUrl, sel: host.sel() });
    });
  }

  function onResult(msg) {
    const req = pending.get(msg.id);
    if (!req) return;
    pending.delete(msg.id);
    if (req.resolve) return req.resolve(msg);
    const { rec } = req;
    rec.inflight = false;
    if (stopped || recs.get(rec.el) !== rec || req.source !== rec.source) return;
    // Slow answers space the checks out, within limits: the first answer can be slow only because
    // the engine was still starting.
    rec.interval = Math.min(MAX_SAMPLE_MS, Math.max(SAMPLE_MS, (performance.now() - req.sentAt) * 1.5));
    if (rec.state === REVEALED || rec.manual) return;
    if (msg.error) {
      // The engine failed on this frame: the video stays as it was (blurred if never checked).
      if (rec.state === PENDING) setState(rec, FAILED);
    } else {
      rec.result = msg.skip ? { s1: null, s2: null } : { s1: msg.s1, s2: msg.s2, boxes: msg.boxes ?? [] };
      rec.fit = getComputedStyle(rec.el).objectFit;
      rec.prevBoxes = rec.boxes;
      apply(rec);
      // Test pages can opt in to diagnostics with <html data-nh-debug>.
      if (document.documentElement.hasAttribute('data-nh-debug')) {
        rec.el.setAttribute('data-nh-frame', JSON.stringify({ s1: msg.s1, s2: msg.s2, faces: msg.boxes ?? [], blurBoxes: rec.boxes.length, ms: Math.round(performance.now() - req.sentAt) }));
      }
    }
    if (rec.again) schedule(rec, 0);
    else if (!rec.el.paused && !rec.el.ended) schedule(rec, rec.interval);
  }

  // ---------------------------------------------------------------- decisions

  /** Show what was decided for the last checked frame (rec.result). */
  function apply(rec) {
    if (rec.state === REVEALED || rec.manual) return;
    const d = decideFrame(rec.result, host.sel());
    if (d.nudity) {
      // Heavy blur over the whole video while frames show nudity; the next clean frame shows it again.
      rec.boxes = [];
      rec.prevBoxes = [];
      setState(rec, EXPLICIT);
    } else {
      rec.boxes = d.boxes.map(grow);
      // A video shown full screen on its own has nothing to draw the boxes on.
      const bare = document.fullscreenElement === rec.el && rec.boxes.length > 0;
      setState(rec, d.whole || bare ? BLOCKED : CLEAN);
    }
    draw();
  }

  // ---------------------------------------------------------------- look-ahead

  /** True while this video is checked ahead (or about to be): the live check stays off. */
  function lookahead(rec) {
    const st = la.status(rec.source);
    if (st === 'ready') {
      if (!rec.laStuck) return true;
      const t = rec.el.currentTime;
      if (!la.decision(rec.source, t - BEHIND, t + GUARD).covered) return false;
      rec.laStuck = false;
      rec.uncoveredSince = 0;
      return true;
    }
    if (st !== 'starting') return false;
    rec.laSince ||= performance.now();
    return performance.now() - rec.laSince < LA_START_MS;
  }

  /** Show what the look-ahead decided for the frame at media time t. */
  function laApply(rec, t) {
    if (rec.state === REVEALED || rec.manual) return;
    const d = la.decision(rec.source, t - BEHIND, t + GUARD);
    rec.prevBoxes = [];
    rec.result = null;
    if (d.nudity) {
      rec.boxes = []; // heavy blur only while the frames around t show nudity
      setState(rec, EXPLICIT);
    } else if (!d.covered) {
      rec.boxes = [];
      setState(rec, PENDING); // not checked yet: blurred
      const now = performance.now();
      rec.uncoveredSince ||= now;
      if (!rec.el.paused && rec.el.readyState >= 3 && now - rec.uncoveredSince > LA_STUCK_MS) {
        rec.laStuck = true; // nothing is coming for this place: check it live
        schedule(rec, 0);
      }
    } else {
      rec.uncoveredSince = 0;
      rec.boxes = d.boxes.map(grow);
      const bare = document.fullscreenElement === rec.el && rec.boxes.length > 0;
      setState(rec, d.whole || bare ? BLOCKED : CLEAN);
    }
    if (document.documentElement.hasAttribute('data-nh-debug')) {
      rec.el.setAttribute('data-nh-la', JSON.stringify({ status: la.status(rec.source), t: +t.toFixed(3), covered: d.covered, boxes: rec.boxes.length, whole: d.whole, ahead: +la.ahead(rec.source, t).toFixed(2), ...la.stats() }));
    }
    rec.fit = getComputedStyle(rec.el).objectFit;
    draw();
  }

  /** Follow every painted frame (or, without requestVideoFrameCallback, every animation frame). */
  function watch(rec) {
    if (rec.vfc || stopped) return;
    const el = rec.el;
    const next = (mediaTime) => {
      rec.vfc = 0;
      if (stopped || recs.get(el) !== rec || !lookahead(rec)) return;
      laApply(rec, mediaTime ?? el.currentTime);
      watch(rec);
    };
    if (el.requestVideoFrameCallback) rec.vfc = { v: el.requestVideoFrameCallback((now, meta) => next(meta.mediaTime)) };
    else rec.vfc = { a: requestAnimationFrame(() => next()) };
  }

  function unwatch(rec) {
    if (!rec.vfc) return;
    if (rec.vfc.v) rec.el.cancelVideoFrameCallback?.(rec.vfc.v);
    else cancelAnimationFrame(rec.vfc.a);
    rec.vfc = 0;
  }

  function grow(b) {
    const w = b.x1 - b.x0;
    const h = b.y1 - b.y0;
    const p = PAD[b.kind] ?? PAD.face;
    return { x0: b.x0 - w * p.side, x1: b.x1 + w * p.side, y0: b.y0 - h * p.top, y1: b.y1 + h * p.bottom };
  }

  /** Settings or the page's on/off state changed: decide again from the last frame. */
  function refresh() {
    if (host.ready()) la.setEnabled(!!(host.canScan() && host.settings().videoLookahead));
    la.redecide();
    for (const rec of recs.values()) {
      if (rec.unseen && !rec.el.paused) rec.result = null; // it played on unchecked: start over
      if (!rec.result) rec.boxes = rec.prevBoxes = [];
      if (rec.result) apply(rec);
      schedule(rec, 0);
    }
    draw();
  }

  // ---------------------------------------------------------------- face boxes over the video

  function ensureLayer() {
    if (layer) return;
    for (const old of document.querySelectorAll(LAYER_TAG)) old.remove(); // from a previous copy
    layer = document.createElement(LAYER_TAG);
    layer.style.cssText = 'all:initial;display:block;position:fixed;inset:0;pointer-events:none;z-index:2147483647';
    shadow = layer.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = 'i{position:absolute;display:block;border-radius:14%;background:rgba(128,128,128,.25);backdrop-filter:blur(var(--b));-webkit-backdrop-filter:blur(var(--b))}';
    shadow.appendChild(style);
    mountLayer();
  }

  /** In full screen only the full-screen element is painted: the boxes have to be inside it. */
  function mountLayer() {
    const fs = document.fullscreenElement;
    const parent = fs && fs.tagName !== 'VIDEO' ? fs : document.documentElement;
    if (parent && layer.parentNode !== parent) parent.appendChild(layer);
  }

  function draw() {
    if (!raf && !stopped) raf = requestAnimationFrame(frame);
  }

  function frame() {
    raf = 0;
    if (stopped) return;
    if (layer && !layer.isConnected) mountLayer(); // the site rebuilt the page
    const on = host.active();
    let moving = false;
    for (const rec of recs.values()) {
      const boxes = on && rec.state === CLEAN && rec.visible && rec.el.isConnected ? [...rec.boxes, ...rec.prevBoxes] : [];
      place(rec, boxes);
      if (boxes.length) moving = true;
    }
    // Follow the video while boxes are shown (scrolling, resizing, layout changes).
    if (moving) raf = requestAnimationFrame(frame);
  }

  function place(rec, boxes) {
    while (rec.divs.length > boxes.length) rec.divs.pop().remove();
    if (!boxes.length) return;
    ensureLayer();
    while (rec.divs.length < boxes.length) rec.divs.push(shadow.appendChild(document.createElement('i')));
    const r = rec.el.getBoundingClientRect();
    const c = contentRect(rec, r);
    const blur = `${host.settings().blurAmount}px`;
    boxes.forEach((b, i) => {
      const x0 = Math.max(r.left, c.x + b.x0 * c.w);
      const y0 = Math.max(r.top, c.y + b.y0 * c.h);
      const x1 = Math.min(r.right, c.x + b.x1 * c.w);
      const y1 = Math.min(r.bottom, c.y + b.y1 * c.h);
      const s = rec.divs[i].style;
      s.left = `${x0}px`;
      s.top = `${y0}px`;
      s.width = `${Math.max(0, x1 - x0)}px`;
      s.height = `${Math.max(0, y1 - y0)}px`;
      s.setProperty('--b', blur);
    });
  }

  /** Where the picture is drawn inside the element (object-fit letterboxing or cropping). */
  function contentRect(rec, r) {
    const vw = rec.el.videoWidth;
    const vh = rec.el.videoHeight;
    if (!vw || !vh || rec.fit === 'fill') return { x: r.left, y: r.top, w: r.width, h: r.height };
    const contain = Math.min(r.width / vw, r.height / vh);
    const scale = { cover: Math.max(r.width / vw, r.height / vh), none: 1, 'scale-down': Math.min(1, contain) }[rec.fit] ?? contain;
    const w = vw * scale;
    const h = vh * scale;
    return { x: r.left + (r.width - w) / 2, y: r.top + (r.height - h) / 2, w, h };
  }

  // ---------------------------------------------------------------- host hooks

  /** Context menu "show / blur this video". */
  function menu(msg) {
    for (const rec of recs.values()) {
      if (rec.el.currentSrc !== msg.src && rec.el.src !== msg.src) continue;
      rec.manual = msg.t === 'block';
      if (rec.manual) clearTimeout(rec.timer);
      setState(rec, msg.t === 'reveal' ? REVEALED : BLOCKED);
    }
    draw();
  }

  function counts() {
    let blurred = 0;
    let scanned = 0;
    for (const rec of recs.values()) {
      if (rec.state === BLOCKED || rec.state === EXPLICIT || (rec.state === CLEAN && rec.boxes.length)) blurred++;
      if (rec.state === BLOCKED || rec.state === EXPLICIT || rec.state === CLEAN || rec.state === REVEALED) scanned++;
    }
    return { blurred, scanned };
  }

  /** The extension is gone: nothing new can be checked, so every playing video is blurred. */
  function orphan() {
    la.setEnabled(false);
    for (const rec of recs.values()) {
      clearTimeout(rec.timer);
      unwatch(rec);
      rec.boxes = [];
      rec.prevBoxes = [];
      if (rec.state === CLEAN) setState(rec, PENDING);
    }
    pending.clear();
    draw();
  }

  /** A fresh copy of this script took over. */
  function stop() {
    stopped = true;
    la.stop();
    cancelAnimationFrame(raf);
    for (const rec of [...recs.values()]) untrack(rec);
    pending.clear();
    io.disconnect();
    document.removeEventListener('visibilitychange', onVisibility);
    document.removeEventListener('fullscreenchange', onFullscreen);
    layer?.remove();
  }

  return { track, scan, forget, onResult, refresh, menu, counts, orphan, stop };
}
