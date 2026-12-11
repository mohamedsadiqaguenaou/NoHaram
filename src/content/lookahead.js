// Video look-ahead (built as lookahead.js, loaded into a page only when it streams video).
//
// Players such as YouTube's load their video in pieces, often 10-30 s ahead of playback, through
// Media Source Extensions. src/content/mse-hook.js copies those pieces; here they are read with
// mediabunny, decoded with the browser's own decoder (WebCodecs) and checked BEFORE they are shown:
//
//   1. Every `step` seconds a decoded frame is checked by the engine (step adapts to its speed).
//   2. Two checked frames that agree (same decision, same number of boxes) settle every frame
//      between them. When they disagree, the frame halfway between is checked, and so on: a binary
//      search for the exact frame where the scene changed.
//   3. The result is a timeline of checked points, each chained to the one before it. A moment of
//      the video counts as checked only if a chain of settled points spans it. Everything else
//      stays blurred (src/content/video.js), so no frame is shown before it was checked.
//
// Exposes globalThis.__noharamLookahead = { create(host) } to the content script.
import { EncodedPacketSink, Input, MP4, ReadableStreamSource, WEBM } from 'mediabunny';
import { decideFrame } from '../shared/policy.js';

const FRAME_SIDE = 512; // longest side of the frames checked (as for live frames)
const MAX_FRAMES = 60; // decoded frames held for the search, per source
const MAX_INFLIGHT = 2; // frames being checked at once, per source
const AHEAD_VISIBLE = 12; // seconds of video checked ahead of the playhead
const AHEAD_HIDDEN = 2; // ... for a video off screen or in a background tab (e.g. the next Short)
const STALE = 0.25; // frames this far behind the playhead are not worth checking any more
const JUMP = 0.5; // a gap between two decoded frames larger than this breaks the chain
const MIN_STEP = 0.25;
const MAX_STEP = 2;

/**
 * @param host.analyze  (dataUrl) => Promise<{ s1, s2, boxes, error?, skip? }>  one frame, by the engine
 * @param host.element  (url) => the <video> playing this MediaSource URL, or null
 * @param host.canScan  () => frames may be checked now
 * @param host.sel      () => current selection
 * @param host.changed  (url) => the timeline or status of url changed
 */
function create(host) {
  const streams = new Map(); // SourceBuffer id -> Stream
  const timelines = new Map(); // MediaSource URL -> Timeline
  let canvas = null;
  let stopped = false;
  let ema = 300; // ms per checked frame (engine round trip), smoothed

  // ------------------------------------------------------------ timeline

  function timeline(url) {
    let tl = timelines.get(url);
    if (!tl) {
      tl = { url, points: [], status: 'starting' };
      timelines.set(url, tl);
    }
    return tl;
  }

  /** Insert a point { t, r, d, prev, ok } keeping points sorted by time. */
  function addPoint(tl, p) {
    const pts = tl.points;
    let i = pts.length;
    while (i > 0 && pts[i - 1].t > p.t) i--;
    pts.splice(i, 0, p);
    if (pts.length > 20000) pts.splice(0, pts.length - 20000);
  }

  function sig(d) {
    return d ? `${d.nudity ? 'n' : ''}${d.whole ? 'w' : ''}${d.boxes.length}` : null;
  }

  /**
   * Two checked frames agree when they lead to the same decision and their boxes are in about the
   * same places: then nothing new can have appeared, and nobody moved far, in between.
   */
  function agree(da, db) {
    if (sig(da) !== sig(db)) return false;
    const left = [...db.boxes];
    for (const x of da.boxes) {
      const i = left.findIndex((y) => iou(x, y) >= 0.3);
      if (i < 0) return false;
      left.splice(i, 1);
    }
    return true;
  }

  /** Decide every point again (the user's selection changed). */
  function redecide() {
    const sel = host.sel();
    for (const tl of timelines.values()) {
      for (const p of tl.points) {
        if (!p.r) continue;
        p.d = p.r.error ? null : decideFrame(p.r, sel);
        // A link that was settled because both ends agreed must agree again.
        if (p.ok && p.prev && p.okBy === 'same' && !(p.d && p.prev.d && agree(p.prev.d, p.d))) p.ok = false;
      }
      host.changed(tl.url);
    }
  }

  /**
   * What is known about the moment [t0, t1] of the video at `url`:
   *   { covered, nudity, whole, boxes }  covered = a chain of settled points spans it.
   */
  function decision(url, t0, t1) {
    const tl = timelines.get(url);
    const none = { covered: false, nudity: false, whole: false, boxes: [] };
    if (!tl) return none;
    const pts = tl.points;
    // The first points at or after t1; walk each chain back to a point at or before t0.
    let lo = 0;
    let hi = pts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pts[mid].t < t1) lo = mid + 1;
      else hi = mid;
    }
    const i = lo;
    for (let k = i; k < Math.min(pts.length, i + 4); k++) {
      const chain = [];
      let p = pts[k];
      while (p && p.d) {
        chain.push(p);
        if (p.t <= t0) break;
        p = p.ok ? p.prev : null;
      }
      if (!p || !p.d || p.t > t0) continue;
      const out = { covered: true, nudity: false, whole: false, boxes: [] };
      for (const q of chain) {
        out.whole ||= q.d.whole;
        out.nudity ||= q.d.nudity;
        out.boxes.push(...q.d.boxes);
      }
      return out;
    }
    return none;
  }

  /** The latest time from which a chain reaches back to (at or before) t. */
  function coveredUntil(tl, t) {
    let end = -1;
    for (const p of tl.points) {
      if (p.t < t || !p.d) continue;
      let q = p;
      while (q && q.d && q.t > t) q = q.ok ? q.prev : null;
      if (q && q.d) end = Math.max(end, p.t);
    }
    return end;
  }

  // ------------------------------------------------------------ streams

  function message(msg) {
    if (stopped) return;
    if (msg.t === 'sb') {
      if (!msg.url) return;
      if (streams.has(msg.id)) stopReader(streams.get(msg.id)); // sent again after a reconnect
      const s = { id: msg.id, url: msg.url, mime: msg.mime, offset: 0, init: null, run: null, reader: null, decoder: null, frames: 0 };
      streams.set(msg.id, s);
      timeline(msg.url).status = 'starting';
      host.changed(msg.url);
      return;
    }
    const s = streams.get(msg.id);
    if (!s) return;
    if (msg.t === 'data') {
      const bytes = new Uint8Array(msg.data);
      s.offset = msg.offset || 0;
      if (isInit(bytes, s.mime)) {
        s.init = bytes;
        restart(s); // the start of the stream, or a new quality / format
      } else if (!s.reader) {
        if (!s.init) return; // media without an init segment cannot be read
        restart(s);
      }
      s.reader?.enqueue(bytes);
    } else if (msg.t === 'reset' || msg.t === 'type') {
      if (msg.t === 'type') s.mime = msg.mime;
      // The player threw away a half-appended piece: start reading again from the init segment.
      if (s.reader) restart(s);
    }
  }

  function isInit(b, mime) {
    if (b.length < 8) return false;
    if (/webm/i.test(mime)) return b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
    const box = String.fromCharCode(b[4], b[5], b[6], b[7]);
    return box === 'ftyp' || box === 'moov';
  }

  function restart(s) {
    stopReader(s);
    let controller;
    const stream = new ReadableStream({ start: (c) => (controller = c) });
    const reader = {
      enqueue: (b) => {
        try {
          controller.enqueue(b);
        } catch {}
      },
      close: () => {
        try {
          controller.close();
        } catch {}
      },
      input: null,
      dead: false,
    };
    s.reader = reader;
    if (s.init) reader.enqueue(s.init);
    s.run = newRun(s);
    read(s, reader, stream).catch(() => {});
  }

  function stopReader(s) {
    if (!s.reader) return;
    s.reader.dead = true;
    s.reader.close();
    try {
      s.reader.input?.dispose();
    } catch {}
    s.reader = null;
    try {
      if (s.decoder?.state !== 'closed') s.decoder?.close();
    } catch {}
    s.decoder = null;
    if (s.run) dropRun(s.run);
    s.run = null;
  }

  async function read(s, reader, stream) {
    const tl = timeline(s.url);
    const input = new Input({ source: new ReadableStreamSource(stream), formats: [MP4, WEBM] });
    reader.input = input;
    let config;
    let track;
    try {
      track = await input.getPrimaryVideoTrack();
      config = track && (await track.getDecoderConfig());
      const ok = config && (await VideoDecoder.isConfigSupported(config)).supported;
      if (!ok) throw new Error('unsupported');
    } catch (e) {
      if (!reader.dead) fail(tl);
      return;
    }
    if (reader.dead) return;
    const decoder = new VideoDecoder({
      output: (frame) => onFrame(s, reader, frame),
      error: () => !reader.dead && fail(tl),
    });
    decoder.configure({ ...config, optimizeForLatency: false });
    s.decoder = decoder;
    tl.status = 'ready';
    host.changed(s.url);

    let needKey = true;
    let gop = []; // packets since the last key frame, held while they are too old to check
    for await (const packet of new EncodedPacketSink(track).packets()) {
      if (reader.dead || stopped) return;
      while (!reader.dead && !stopped && busy(s)) await sleep(80);
      if (reader.dead || stopped) return;
      const t = packet.timestamp + s.offset;
      if (packet.type === 'key') {
        needKey = false;
        gop = [];
      }
      if (needKey) continue;
      const chunk = new EncodedVideoChunk({ type: packet.type, timestamp: Math.round(t * 1e6), duration: Math.round(packet.duration * 1e6), data: packet.data });
      // Too old to be shown again: keep it only in case a later frame needs it to decode.
      if (t + packet.duration < playhead(s) - STALE) {
        gop.push(chunk);
        continue;
      }
      try {
        for (const c of gop) decoder.decode(c);
        gop = [];
        decoder.decode(chunk);
      } catch {
        if (!reader.dead) fail(tl);
        return;
      }
    }
  }

  function fail(tl) {
    tl.status = 'failed';
    host.changed(tl.url);
  }

  function playhead(s) {
    return host.element(s.url)?.currentTime ?? 0;
  }

  /** Hold the reading back: enough is decoded, waiting or checked ahead. */
  function busy(s) {
    if (!host.canScan()) return true;
    const run = s.run;
    if (!run) return false;
    if ((s.decoder?.decodeQueueSize ?? 0) > 6) return true;
    if (run.held >= MAX_FRAMES || run.queue.length > 4) return true;
    // Enough is settled ahead of where the video is now (after a seek, that is a new place: the
    // furthest frame read so far says nothing about it).
    const el = host.element(s.url);
    const visible = el && !document.hidden && isOnScreen(el);
    const t = el?.currentTime ?? 0;
    return decision(s.url, t, t + (visible ? AHEAD_VISIBLE : AHEAD_HIDDEN)).covered;
  }

  function isOnScreen(el) {
    const r = el.getBoundingClientRect();
    return r.bottom > -200 && r.top < innerHeight + 200 && r.width > 0 && r.height > 0;
  }

  // ------------------------------------------------------------ frames

  /**
   * A run is one stretch of frames decoded without a gap. `last` is the newest point of the run's
   * chain; `pending` holds the decoded frames after it, waiting to become part of a gap.
   */
  function newRun(s) {
    return { s, tl: timeline(s.url), last: null, pending: [], gaps: [], queue: [], inflight: 0, held: 0, prevT: null, chain: Promise.resolve(), dead: false };
  }

  function dropRun(run) {
    run.dead = true;
    for (const f of run.pending) f.bmp.close();
    for (const g of run.gaps) for (const f of g.frames) f.bmp.close();
    for (const q of run.queue) q.f.bmp.close();
    run.pending = [];
    run.gaps = [];
    run.queue = [];
    run.held = 0;
  }

  function onFrame(s, reader, frame) {
    const run = s.run;
    const t = frame.timestamp / 1e6;
    if (reader.dead || !run || run.dead) return frame.close();
    const tl = run.tl;
    const stale = t < playhead(s) - STALE;
    const known = !stale && decision(tl.url, t, t).covered;
    let bitmap = null;
    if (stale || known) frame.close();
    else {
      const scale = Math.min(1, FRAME_SIDE / Math.max(frame.displayWidth, frame.displayHeight));
      bitmap = createImageBitmap(frame, { resizeWidth: Math.max(1, Math.round(frame.displayWidth * scale)), resizeHeight: Math.max(1, Math.round(frame.displayHeight * scale)), resizeQuality: 'medium' }).finally(() => frame.close());
      run.held++;
    }
    run.chain = run.chain.then(async () => {
      const bmp = bitmap && (await bitmap.catch(() => null));
      if (run.dead) return bmp?.close();
      const jump = run.prevT !== null && Math.abs(t - run.prevT) > JUMP;
      run.prevT = t;
      if (bitmap && !bmp) run.held--;
      if (stale || jump || (bitmap && !bmp)) breakChain(run);
      if (stale) return;
      if (known) {
        // Already settled by an earlier pass over this stretch: continue the chain from its point.
        breakChain(run);
        const p = lastPointAtOrBefore(tl, t);
        if (p) run.last = p;
        return;
      }
      if (!bmp) return;
      takeFrame(run, { t, bmp });
    });
  }

  function lastPointAtOrBefore(tl, t) {
    let best = null;
    for (const p of tl.points) if (p.t <= t && p.d && (!best || p.t > best.t)) best = p;
    return best;
  }

  /** The frames held since the last point can no longer be chained: let them go. */
  function breakChain(run) {
    for (const f of run.pending) f.bmp.close();
    run.held -= run.pending.length;
    run.pending = [];
    run.last = null;
  }

  function step() {
    return Math.min(MAX_STEP, Math.max(MIN_STEP, (ema / 1000) * 2.5));
  }

  function takeFrame(run, f) {
    if (!run.last) {
      // The first frame of a chain is checked by itself.
      run.last = newPoint(run, f, null);
      return;
    }
    if (f.t - run.last.t >= step() || run.pending.length + 1 >= MAX_FRAMES / 2) {
      const a = run.last;
      const b = newPoint(run, f, a);
      run.gaps.push({ a, b, frames: run.pending });
      run.pending = [];
      run.last = b;
      settle(run);
    } else run.pending.push(f);
  }

  function newPoint(run, f, prev) {
    const p = { t: f.t, r: null, d: null, prev, ok: false, okBy: '' };
    addPoint(run.tl, p);
    run.queue.push({ p, f });
    pump(run);
    return p;
  }

  /** Check the waiting frames, earliest first. */
  function pump(run) {
    while (!run.dead && run.inflight < MAX_INFLIGHT && run.queue.length) {
      run.queue.sort((x, y) => x.p.t - y.p.t);
      const { p, f } = run.queue.shift();
      run.inflight++;
      const started = performance.now();
      const dataUrl = toDataUrl(f.bmp);
      f.bmp.close();
      run.held--;
      host
        .analyze(dataUrl)
        .then((r) => r, (e) => ({ error: String(e) }))
        .then((r) => {
          run.inflight--;
          if (!r.error) ema = ema * 0.8 + (performance.now() - started) * 0.2;
          p.r = r.skip ? { s1: null, s2: null, boxes: [] } : r;
          p.d = r.error ? null : decideFrame(p.r, host.sel());
          if (!run.dead) {
            settle(run);
            pump(run);
          }
          host.changed(run.tl.url);
        });
    }
  }

  /** Settle the gaps whose two ends are known: agree, or search the frame halfway between. */
  function settle(run) {
    const keep = [];
    for (const g of run.gaps) {
      const { a, b } = g;
      if (!a.r || !b.r) {
        keep.push(g);
        continue;
      }
      if (!a.d || !b.d) {
        // One end could not be checked: the frames between stay blurred.
        for (const f of g.frames) f.bmp.close();
        run.held -= g.frames.length;
        continue;
      }
      if (!g.frames.length || agree(a.d, b.d)) {
        b.ok = true;
        b.okBy = g.frames.length ? 'same' : 'adjacent';
        for (const f of g.frames) f.bmp.close();
        run.held -= g.frames.length;
        continue;
      }
      const mid = g.frames.length >> 1;
      const m = g.frames[mid];
      const p = { t: m.t, r: null, d: null, prev: a, ok: false, okBy: '' };
      addPoint(run.tl, p);
      b.prev = p;
      run.queue.push({ p, f: m });
      keep.push({ a, b: p, frames: g.frames.slice(0, mid) }, { a: p, b, frames: g.frames.slice(mid + 1) });
    }
    run.gaps = keep;
    pump(run);
  }

  function toDataUrl(bmp) {
    canvas ??= document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    canvas.getContext('2d').drawImage(bmp, 0, 0);
    return canvas.toDataURL('image/jpeg', 0.85);
  }

  // ------------------------------------------------------------ host side

  function status(url) {
    return timelines.get(url)?.status ?? 'none';
  }

  /** Debug: seconds of video settled ahead of t. */
  function ahead(url, t) {
    const tl = timelines.get(url);
    if (!tl) return 0;
    const end = coveredUntil(tl, t);
    return end < 0 ? 0 : end - t;
  }

  /** The page dropped this MediaSource URL (new video): free what belongs to it. */
  function forget(url) {
    for (const s of [...streams.values()]) {
      if (s.url !== url) continue;
      stopReader(s);
      streams.delete(s.id);
    }
    timelines.delete(url);
  }

  function stop() {
    stopped = true;
    for (const s of streams.values()) stopReader(s);
    streams.clear();
    timelines.clear();
  }

  return { message, status, decision, ahead, redecide, forget, stop, stats: () => ({ ema: Math.round(ema), step: step() }) };
}

function iou(a, b) {
  const iw = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
  const ih = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  const inter = iw * ih;
  const union = (a.x1 - a.x0) * (a.y1 - a.y0) + (b.x1 - b.x0) * (b.y1 - b.y0) - inter;
  return union > 0 ? inter / union : 0;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

globalThis.__noharamLookahead = { create };
