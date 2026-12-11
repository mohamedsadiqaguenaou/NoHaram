// Real-site test of the video look-ahead: loads dist/chrome, plays YouTube videos and records, over
// time, how much of the video was checked ahead of the playhead, what was shown blurred, and
// whether the player kept playing (the hook must never disturb it). Needs network access.
//
//   node test/youtube.mjs [--headful] [--out <dir for screenshots>] [url...]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const value = (n) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : '';
};
const OUT = value('out') && path.resolve(value('out'));
const URLS = argv.filter((a, i) => /^https?:/.test(a) && argv[i - 1] !== '--out');
if (!URLS.length) URLS.push('https://www.youtube.com/watch?v=kJQP7kiw5Fk', 'https://www.youtube.com/watch?v=aqz-KE-bpKQ');
const EXT = path.join(ROOT, 'dist', 'chrome');
const WATCH_S = 30;
const SEEK_TO = 95;
const STARTUP_S = 5; // the first seconds: the engine may still be warming up (blurred meanwhile)

const browser = await puppeteer.launch({
  headless: !flag('headful'),
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-first-run', '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--lang=en-US'],
  defaultViewport: { width: 1400, height: 900 },
});
await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('background.js'), { timeout: 20000 });

const report = [];
for (const url of URLS) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e).slice(0, 200)));
  await page.evaluateOnNewDocument(() => {
    const mark = () => document.documentElement?.setAttribute('data-nh-debug', '');
    mark();
    document.addEventListener('DOMContentLoaded', mark);
  });
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });

  const probe = () =>
    page.evaluate(() => {
      const v = [...document.querySelectorAll('video')].find((x) => x.currentSrc) ?? document.querySelector('video');
      if (!v) return null;
      const la = v.getAttribute('data-nh-la');
      return { t: v.currentTime, paused: v.paused, state: v.getAttribute('data-nh'), la: la && JSON.parse(la), w: v.videoWidth };
    });

  const samples = [];
  const watch = async (seconds, label) => {
    const t0 = Date.now();
    while (Date.now() - t0 < seconds * 1000) {
      const s = await probe();
      if (s) samples.push({ ...s, at: Date.now() - t0, label });
      await new Promise((r) => setTimeout(r, 200));
    }
  };
  await watch(WATCH_S, 'play');
  if (OUT) {
    fs.mkdirSync(OUT, { recursive: true });
    await page.screenshot({ path: path.join(OUT, `yt-${report.length}.png`) });
  }
  // Seek far ahead: the video must stay blurred until the new place is checked, then clear.
  // Through YouTube's own player (setting currentTime directly does not make it load the new place).
  await page.evaluate((to) => {
    const player = document.getElementById('movie_player');
    if (player?.seekTo) player.seekTo(to, true);
    else [...document.querySelectorAll('video')].find((x) => x.currentSrc).currentTime = to;
  }, SEEK_TO);
  const seekAt = samples.length;
  await watch(15, 'seek');

  const played = samples.filter((s) => s.label === 'play');
  const playing = played.filter((s) => !s.paused && s.t > STARTUP_S);
  const startup = played.filter((s) => !s.paused && s.t <= STARTUP_S);
  const firstChecked = startup.find((s) => s.la?.covered);
  const uncovered = playing.filter((s) => s.la && !s.la.covered);
  const afterSeek = samples.slice(seekAt);
  const firstCovered = afterSeek.find((s) => s.la?.covered && s.la.t >= SEEK_TO);
  const r = {
    url,
    errors,
    advanced: +(played.at(-1)?.t - played[0]?.t || 0).toFixed(1),
    status: played.at(-1)?.la?.status ?? 'none',
    samplesPlaying: playing.length,
    uncoveredWhilePlaying: uncovered.length,
    uncoveredTimes: uncovered.slice(0, 8).map((s) => +s.t.toFixed(2)),
    medianAheadS: median(playing.map((s) => s.la?.ahead ?? 0)),
    states: count(playing.map((s) => s.state)),
    engineMs: played.at(-1)?.la?.ema,
    step: played.at(-1)?.la?.step,
    blurredAtStartS: firstChecked ? +firstChecked.t.toFixed(2) : null,
    seekToCoveredMs: firstCovered ? firstCovered.at : null,
    afterSeekAdvanced: +(afterSeek.at(-1)?.t - SEEK_TO || 0).toFixed(1),
  };
  report.push(r);
  console.log(JSON.stringify(r, null, 1));
  if (flag('verbose')) for (const s of samples) console.log(`${s.label} ${s.at}ms t=${s.t.toFixed(2)} ${s.paused ? 'paused' : ''} ${s.state} ${JSON.stringify(s.la)}`);
  await page.close();
}
await browser.close();

let failed = 0;
for (const r of report) {
  const checks = [
    ['the player kept playing', r.advanced > WATCH_S * 0.5],
    ['look-ahead ran', r.status === 'ready'],
    ['checked within the first 5 s of playback', r.blurredAtStartS !== null],
    ['checked ahead of the playhead while playing, after the start (>=95% of samples)', r.samplesPlaying > 0 && r.uncoveredWhilePlaying / r.samplesPlaying <= 0.05],
    // Headless YouTube sometimes never loads the new place after a seek (even without NoHaram).
    r.afterSeekAdvanced > 0 ? ['after a seek, checked again within 5 s', r.seekToCoveredMs !== null && r.seekToCoveredMs < 5000] : ['after a seek (SKIP: the player did not move)', true],
    ['no page errors', r.errors.length === 0],
  ];
  for (const [name, ok] of checks) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${new URL(r.url).searchParams.get('v')}: ${name}`);
    if (!ok) failed++;
  }
}
process.exit(failed ? 1 : 0);

function median(xs) {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return s.length ? +s[s.length >> 1].toFixed(2) : null;
}
function count(xs) {
  const o = {};
  for (const x of xs) o[x] = (o[x] ?? 0) + 1;
  return o;
}
