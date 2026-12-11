// Video test: loads dist/chrome, plays videos built from labelled photos and checks what gets
// blurred: body and face areas (same-origin, CORS and MediaStream videos), the whole video when its frames
// cannot be read (cross-origin without CORS), and a fresh start when the source changes.
//
//   node test/video.mjs --images <dir> [--headful] [--out <dir for screenshots>]
//
// <dir> must contain labels.json ({ "file.jpg": "female"|"male"|"both"|"none" }). Needs ffmpeg.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : def;
};
const IMAGES = path.resolve(arg('images', ''));
const OUT = arg('out', '') && path.resolve(arg('out'));
const HEADFUL = argv.includes('--headful');
const EXT = path.join(ROOT, 'dist', 'chrome');
if (!fs.existsSync(path.join(IMAGES, 'labels.json'))) throw new Error('pass --images <dir> containing labels.json');
if (!fs.existsSync(path.join(EXT, 'manifest.json'))) throw new Error('build first: npm run build:chrome');

// ---------------------------------------------------------------- clips
const labels = JSON.parse(fs.readFileSync(path.join(IMAGES, 'labels.json'), 'utf8'));
const pick = (kind, i = 0) => Object.keys(labels).filter((f) => labels[f] === kind && /\.jpe?g$/i.test(f))[i];
const SEGMENT_S = 4;
// Each photo is shown for SEGMENT_S seconds, letterboxed into 16:9.
const SEGMENTS = ['female', 'none', 'male', 'female'];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nh-video-'));
function clip(name, kinds, offset) {
  const out = path.join(tmp, `${name}.webm`);
  const inputs = kinds.flatMap((k, i) => ['-loop', '1', '-t', String(SEGMENT_S), '-i', path.join(IMAGES, pick(k, offset + i))]);
  const scale = kinds.map((_, i) => `[${i}:v]scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=10[v${i}]`).join(';');
  const concat = `${kinds.map((_, i) => `[v${i}]`).join('')}concat=n=${kinds.length}:v=1:a=0[out]`;
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...inputs, '-filter_complex', `${scale};${concat}`, '-map', '[out]', '-c:v', 'libvpx', '-b:v', '1M', out]);
  return out;
}
const CLIPS = { main: clip('main', SEGMENTS, 0), other: clip('other', ['none', 'male'], 5) };

// ---------------------------------------------------------------- test site
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const cors = url.searchParams.has('cors') ? { 'access-control-allow-origin': '*' } : {};
  if (url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(page());
  }
  if (url.pathname === '/img') {
    res.writeHead(200, { 'content-type': 'image/jpeg', ...cors });
    return res.end(fs.readFileSync(path.join(IMAGES, pick('female', 2))));
  }
  const m = /^\/v\/(\w+)\.webm$/.exec(url.pathname);
  if (!m || !CLIPS[m[1]]) {
    res.writeHead(404);
    return res.end();
  }
  const data = fs.readFileSync(CLIPS[m[1]]);
  const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const head = { 'content-type': 'video/webm', 'accept-ranges': 'bytes', ...cors };
  if (!range) {
    res.writeHead(200, { ...head, 'content-length': data.length });
    return res.end(data);
  }
  const start = Number(range[1]);
  const end = range[2] ? Number(range[2]) : data.length - 1;
  res.writeHead(206, { ...head, 'content-range': `bytes ${start}-${end}/${data.length}`, 'content-length': end - start + 1 });
  res.end(data.subarray(start, end + 1));
});
await new Promise((r) => server.listen(0, r)); // all interfaces: localhost and 127.0.0.1 are two origins
const PORT = server.address().port;
const OTHER = `http://127.0.0.1:${PORT}`; // another origin

function page() {
  const v = (id, src, extra = '') => `<figure><video id="${id}" src="${src}" muted autoplay loop playsinline ${extra}></video><figcaption>${id}</figcaption></figure>`;
  return `<!doctype html><html data-nh-debug><head><meta charset="utf-8"><title>NoHaram video</title>
<style>body{font:14px sans-serif;margin:16px} figure{display:inline-block;margin:6px} video{width:480px;height:270px;background:#000}
 #cover{object-fit:cover;width:300px;height:270px}</style></head><body>
${v('same', '/v/main.webm')}
${v('cover', '/v/main.webm')}
${v('cors', `${OTHER}/v/main.webm?cors`, 'crossorigin="anonymous"')}
${v('nocors', `${OTHER}/v/main.webm`)}
<figure><video id="stream" muted autoplay playsinline></video><figcaption>stream</figcaption></figure>
<script>
 const c = document.createElement('canvas'); c.width = 640; c.height = 360;
 const img = new Image(); img.crossOrigin = 'anonymous'; img.src = '/img';
 img.onload = () => {
   const g = c.getContext('2d');
   const s = Math.min(640 / img.width, 360 / img.height);
   setInterval(() => { g.fillStyle = '#000'; g.fillRect(0, 0, 640, 360); g.drawImage(img, (640 - img.width * s) / 2, (360 - img.height * s) / 2, img.width * s, img.height * s); }, 100);
   document.getElementById('stream').srcObject = c.captureStream(10);
 };
</script></body></html>`;
}

// ---------------------------------------------------------------- browser
const browser = await puppeteer.launch({
  headless: !HEADFUL,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-first-run', '--autoplay-policy=no-user-gesture-required'],
  defaultViewport: { width: 1600, height: 1000 },
});
const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('background.js'), { timeout: 20000 });
const extBase = `chrome-extension://${new URL(swTarget.url()).host}`;
const control = await browser.newPage();
await control.goto(`${extBase}/popup.html`);
for (let i = 0; i < 50; i++) {
  if (await control.evaluate(async () => !!(await chrome.storage.local.get('settings')).settings)) break;
  await new Promise((r) => setTimeout(r, 100));
}
await control.evaluate(async () => {
  const { settings } = await chrome.storage.local.get('settings');
  await chrome.storage.local.set({ settings: { ...settings, blurFemale: true, blurMale: false, blurNudity: true, blurUnknown: true, failClosed: true } });
});

const tab = await browser.newPage();
const errors = [];
tab.on('pageerror', (e) => errors.push(String(e)));
await tab.goto(`http://localhost:${PORT}/`, { waitUntil: 'domcontentloaded' });

const IDS = ['same', 'cover', 'cors', 'nocors', 'stream'];
const snap = () =>
  tab.evaluate((ids) =>
    Object.fromEntries(
      ids.map((id) => {
        const v = document.getElementById(id);
        const f = v.getAttribute('data-nh-frame');
        return [id, { t: Math.round(v.currentTime * 10) / 10, state: v.getAttribute('data-nh'), frame: f && JSON.parse(f) }];
      }),
    ),
  IDS);

// Watch two loops of the main clip; record each video's state over time.
const timeline = Object.fromEntries(IDS.map((id) => [id, []]));
const shots = [];
const t0 = Date.now();
while (Date.now() - t0 < SEGMENTS.length * SEGMENT_S * 1000 * 2) {
  const s = await snap();
  for (const id of IDS) {
    const e = s[id];
    const seg = id === 'stream' ? 'female' : SEGMENTS[Math.floor(e.t / SEGMENT_S) % SEGMENTS.length];
    timeline[id].push({ at: Date.now() - t0, t: e.t, seg, state: e.state, faces: e.frame?.faces?.length ?? null, bodies: e.frame?.faces?.filter((b) => b.kind === 'body').length ?? null, found: e.frame?.faces?.map((b) => `${b.kind}:${b.female.toFixed(2)}`).join(','), s2: e.frame?.s2, blurBoxes: e.frame?.blurBoxes ?? null, ms: e.frame?.ms ?? null });
  }
  if (OUT && shots.length < 6 && s.same.frame?.blurBoxes && Date.now() - t0 > shots.length * 2500) {
    fs.mkdirSync(OUT, { recursive: true });
    const file = path.join(OUT, `video-${shots.length}.png`);
    await tab.screenshot({ path: file });
    shots.push(file);
  }
  await new Promise((r) => setTimeout(r, 250));
}

// Source change: a new clip starts unscanned (blurred while scanning), then is checked again.
await tab.evaluate(() => {
  const v = document.getElementById('same');
  window.__states = [];
  new MutationObserver(() => window.__states.push({ t: Math.round(v.currentTime * 10) / 10, state: v.getAttribute('data-nh') })).observe(v, { attributes: true, attributeFilter: ['data-nh'] });
  v.src = '/v/other.webm';
  v.play();
});
await new Promise((r) => setTimeout(r, 4000));
const afterChange = await tab.evaluate(() => window.__states);

// ---------------------------------------------------------------- report
const summary = {};
for (const id of IDS) {
  const bySeg = {};
  for (const e of timeline[id]) {
    const k = `${e.seg}:${e.state}${e.blurBoxes ? `+${e.blurBoxes}box` : ''}`;
    bySeg[k] = (bySeg[k] ?? 0) + 1;
  }
  const ms = timeline[id].map((e) => e.ms).filter((x) => x != null).sort((a, b) => a - b);
  summary[id] = { samples: bySeg, medianAnswerMs: ms.length ? ms[ms.length >> 1] : null };
}
if (argv.includes('--verbose')) console.log(timeline.same.map((e) => `${e.at}ms t=${e.t} ${e.seg} ${e.state} found=${e.faces} bodies=${e.bodies} boxes=${e.blurBoxes} ${e.found ?? ''} ${e.s2 ? JSON.stringify(e.s2) : ''}`).join('\n'));
console.log(JSON.stringify({ summary, afterChange: afterChange.map((e) => `${e.t}s:${e.state}`).join(' '), errors, shots }, null, 1));

const checks = [];
const has = (id, pred) => timeline[id].some(pred);
checks.push(['same: boxes on a woman segment', has('same', (e) => e.seg === 'female' && e.blurBoxes > 0 && e.state === 'c')]);
checks.push(['same: whole bodies found', has('same', (e) => e.seg === 'female' && e.bodies > 0)]);
checks.push(['same: men segment left visible (after its first answer)', !timeline.same.some((e) => e.seg === 'male' && e.t % SEGMENT_S > 2.5 && (e.blurBoxes > 0 || e.state === 'b'))]);
checks.push(['same: no boxes or blur on the people-free segment (after its first answer)', !timeline.same.some((e) => e.seg === 'none' && e.t % SEGMENT_S > 2.5 && (e.blurBoxes > 0 || e.state === 'b'))]);
checks.push(['cover: boxes too', has('cover', (e) => e.blurBoxes > 0)]);
checks.push(['cors: frames readable, boxes', has('cors', (e) => e.blurBoxes > 0)]);
checks.push(['nocors: unreadable -> failed (blurred)', timeline.nocors.at(-1).state === 'e']);
checks.push(['stream: srcObject frames checked', has('stream', (e) => e.blurBoxes > 0 || e.state === 'b')]);
checks.push(['source change: back to pending, then checked', afterChange.some((e) => e.state === 'p') && ['c', 'b'].includes(afterChange.at(-1).state)]);
checks.push(['no page errors', errors.length === 0]);
let failed = 0;
for (const [name, ok] of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failed++;
}
await browser.close();
server.close();
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
