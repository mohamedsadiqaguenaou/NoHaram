// Host side of the inference engine: fetch + decode on the host (extension page), inference in a
// pool of dedicated workers. Used by the Chrome offscreen document and the Firefox background page.
//
// Scheduling: the fast Stage 1 check of every queued image runs before any slow Stage 2 check,
// so pictures without people (most of a page) are released in ~0.1 s even while photos of
// people are still being examined.
import { IS_MOBILE } from '../shared/browser.js';
import { stage2Parts, videoParts } from '../shared/policy.js';
import { loadBitmap, SkipImage } from './image-loader.js';

const MAX_PARALLEL_FETCHES = 6;
// Video frames first (a playing video waits for them, blurred), then Stage 1, then Stage 2.
const PRIORITY_VIDEO = 0;
const PRIORITY_STAGE1 = 1;
const PRIORITY_STAGE2 = 2;
const GPU_START_TIMEOUT_MS = 30000; // a GPU worker not ready by then (e.g. hung driver) is dropped
const GPU_MAX_FAILURES = 3; // consecutive failed jobs (e.g. GPU device lost) before the CPU takes over
const MAX_START_CRASHES = 3; // crashes while loading before a worker is given up

/** Each worker holds every model (~160 MB of JS + WASM heap), so size the pool by memory too. */
export function defaultPoolSize() {
  const cores = navigator.hardwareConcurrency || 4;
  const memory = navigator.deviceMemory; // GB, Chromium only (capped at 8)
  if (IS_MOBILE) return 1;
  if (cores >= 8 && memory >= 8) return 3;
  if (cores >= 4 && (memory === undefined || memory >= 4)) return 2;
  return 1;
}

class EngineWorker {
  constructor(url, onReady) {
    this.url = url;
    this.onReady = onReady;
    this.busy = false;
    this.failures = 0; // consecutive failed jobs
    this.pending = new Map();
    this.spawn();
  }

  spawn() {
    if (this.disposed) return;
    this.isReady = false;
    const t0 = performance.now();
    this.ready = new Promise((resolve, reject) => {
      this.worker = new Worker(this.url, { type: 'module', name: 'noharam-engine' });
      this.worker.onmessage = ({ data }) => {
        if (data.type === 'ready') {
          if (data.error) reject(new Error(data.error));
          else {
            this.isReady = true;
            this.ep = data.ep ?? 'wasm';
            this.startupMs = Math.round(performance.now() - t0);
            this.threads = data.threads ?? 1;
            this.crashes = 0;
            this.onReady?.(this);
            resolve();
          }
          return;
        }
        const p = this.pending.get(data.id);
        if (!p) return;
        this.pending.delete(data.id);
        if (data.error) p.reject(new Error(data.error));
        else p.resolve(data.result);
      };
      this.worker.onerror = (e) => {
        // A crashed worker (e.g. out of memory) fails its jobs and is replaced, with backoff.
        e.preventDefault?.();
        const err = new Error(`engine worker crashed: ${e.message || 'unknown'}`);
        err.crashed = true; // `ready` is replaced below by the respawn
        reject(err); // no-op if it had already loaded
        for (const p of this.pending.values()) p.reject(err);
        this.pending.clear();
        this.worker.terminate();
        this.isReady = false; // never hand jobs to the dead worker
        this.crashes = (this.crashes ?? 0) + 1;
        const delay = Math.min(30000, 1000 * 2 ** (this.crashes - 1));
        this.ready = new Promise((r) => (this.respawnTimer = setTimeout(r, delay))).then(() => {
          this.spawn();
          return this.ready;
        });
        this.ready.catch(() => {});
      };
    });
    this.ready.catch(() => {});
  }

  /** Stop for good: terminate, and cancel a pending respawn after a crash. */
  dispose() {
    this.disposed = true;
    this.isReady = false;
    clearTimeout(this.respawnTimer);
    this.worker.terminate();
    for (const p of this.pending.values()) p.reject(new Error('engine worker closed'));
    this.pending.clear();
  }

  run(message, transfer = []) {
    const id = Math.random().toString(36).slice(2);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, ...message }, transfer);
    });
  }
}

/**
 * Threads per worker: all logical processors but one (left for the page and the browser),
 * shared between the workers. More threads need cross-origin isolation (SharedArrayBuffer).
 */
export function threadsPerWorker(poolSize) {
  // On big.LITTLE phones extra threads land on slow cores.
  if (!self.crossOriginIsolated || IS_MOBILE) return 1;
  const cores = navigator.hardwareConcurrency || 2;
  return Math.max(1, Math.floor((cores - 1) / poolSize));
}

/**
 * True when this context can run WebGPU (an adapter exists; a worker can then request it).
 * A software ("fallback") adapter runs on the CPU and is slower than the WASM workers: it only
 * counts when the user asked for the GPU explicitly.
 */
async function webGpuAvailable(allowFallback) {
  try {
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter) return false;
    return allowFallback || !(adapter.info?.isFallbackAdapter ?? adapter.isFallbackAdapter);
  } catch {
    return false;
  }
}

/**
 * Resolves when the worker's models have loaded. A crash while loading is retried by the
 * worker's own respawn (a few times); a load error (missing file, unsupported model) is final.
 */
async function loaded(worker) {
  for (;;) {
    try {
      return await worker.ready;
    } catch (err) {
      if (!err.crashed || worker.crashes >= MAX_START_CRASHES) throw err;
    }
  }
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(message)), ms)))]).finally(() => clearTimeout(timer));
}

export class WorkerPool {
  /**
   * With a GPU (WebGPU adapter and gpuWorkerUrl), inference runs in one GPU worker: it is several
   * times faster than any number of CPU workers, and CPU workers next to it only take jobs it
   * would finish sooner. Without one, `size` CPU (WASM) workers share the CPU's threads.
   * @param size          number of CPU workers
   * @param workerUrl     CPU worker script
   * @param gpuWorkerUrl  GPU worker script; null = CPU only
   * @param forceGpu      use any WebGPU adapter, even a software one (the user chose "GPU")
   */
  constructor({ size = defaultPoolSize(), workerUrl, gpuWorkerUrl = null, forceGpu = false }) {
    this.size = Math.max(1, size);
    const url = new URL(workerUrl);
    url.searchParams.set('threads', String(threadsPerWorker(this.size)));
    this.workerUrl = url.href;
    this.waiters = [[], [], []]; // per priority
    this.fetching = 0;
    this.fetchWaiters = [];
    this.stats = newTimings();
    this.workers = []; // workers whose models loaded: the ones jobs go to
    this.cpuWorkers = [];
    this.failed = null;
    this.forceGpu = forceGpu;
    // 'off' (not wanted), 'loading', 'on', or 'unavailable' (wanted, but no usable GPU)
    this.gpuState = gpuWorkerUrl ? 'loading' : 'off';
    this.starting = true; // until every worker it starts with has loaded (or failed)
    this.started = this.start(gpuWorkerUrl).finally(() => {
      this.starting = false;
    });
    this.started.catch((err) => {
      // No worker could load the models: fail queued and future jobs instead of waiting forever.
      this.failed = err;
      for (const queue of this.waiters) queue.splice(0).forEach((resume) => resume());
    });
  }

  async start(gpuWorkerUrl) {
    const gpu = gpuWorkerUrl && (await webGpuAvailable(this.forceGpu)) ? new EngineWorker(gpuWorkerUrl, () => this.wake()) : null;
    if (gpuWorkerUrl && !gpu) this.gpuState = 'unavailable';
    // Start one CPU worker first: loading the models in several workers at once would delay the
    // first answer. With a GPU, it answers the first images while the (slower to start) GPU
    // worker loads, then retires.
    const first = this.startCpuWorker();
    if (gpu) {
      first.catch(() => {});
      try {
        // No retry: if the GPU worker crashes or fails to load, the CPU is the safer choice.
        await withTimeout(gpu.ready, GPU_START_TIMEOUT_MS, 'GPU worker did not start in time');
        this.add(gpu);
        this.gpuState = 'on';
        this.retireCpuWorkers();
        return;
      } catch (err) {
        this.dropGpu(gpu, err);
      }
    }
    await first;
    await this.startMoreCpuWorkers();
  }

  startMoreCpuWorkers() {
    const rest = [];
    for (let i = 1; i < this.size; i++) rest.push(this.startCpuWorker());
    return Promise.allSettled(rest);
  }

  startCpuWorker() {
    const worker = new EngineWorker(this.workerUrl, () => this.wake());
    this.cpuWorkers.push(worker);
    return loaded(worker).then(
      () => (worker.retired ? worker.dispose() : this.add(worker)),
      (err) => {
        worker.dispose();
        throw err;
      },
    );
  }

  /** The GPU worker failed to start, or broke later: the CPU workers take over. */
  dropGpu(gpu, err) {
    this.gpuError = String(err?.message || err);
    this.gpuState = 'unavailable';
    console.warn('NoHaram: GPU worker failed, using the CPU:', this.gpuError);
    this.remove(gpu);
  }

  /** The GPU worker took over: CPU workers stop taking jobs and close once idle. */
  retireCpuWorkers() {
    for (const worker of this.cpuWorkers) {
      worker.retired = true;
      if (!worker.busy) this.remove(worker);
    }
    this.cpuWorkers = [];
  }

  add(worker) {
    this.workers.push(worker);
    this.wake();
  }

  remove(worker) {
    this.workers = this.workers.filter((w) => w !== worker);
    worker.dispose();
  }

  wake() {
    this.waiters.find((q) => q.length)?.shift()();
  }

  async ready() {
    await this.started;
  }

  async acquire(priority) {
    for (;;) {
      if (this.failed) throw this.failed;
      // Only loaded workers are in the pool; one that crashed is respawning (not ready): it is
      // used only when no worker is ready.
      const anyReady = this.workers.some((w) => w.isReady);
      // Work waits while more urgent work is queued.
      const urgentWaiting = this.waiters.slice(0, priority).some((q) => q.length > 0);
      const free = urgentWaiting ? null : this.workers.find((w) => !w.busy && !w.retired && (w.isReady || !anyReady));
      if (free) {
        free.busy = true;
        try {
          await free.ready;
          return free;
        } catch (err) {
          // Its respawn failed to load the models: fail this job.
          this.release(free);
          throw err;
        }
      }
      await new Promise((resolve) => this.waiters[priority].push(resolve));
    }
  }

  release(worker) {
    worker.busy = false;
    if (worker.retired) this.remove(worker);
    this.wake();
  }

  async withFetchSlot(fn) {
    while (this.fetching >= MAX_PARALLEL_FETCHES) await new Promise((r) => this.fetchWaiters.push(r));
    this.fetching++;
    try {
      return await fn();
    } finally {
      this.fetching--;
      this.fetchWaiters.shift()?.();
    }
  }

  async runOn(priority, message, transfer) {
    const worker = await this.acquire(priority);
    try {
      const result = await worker.run(message, transfer);
      worker.failures = 0;
      return result;
    } catch (err) {
      // A GPU worker whose jobs keep failing (e.g. the GPU device was lost) without crashing
      // would fail every image from now on: hand over to the CPU.
      if (worker.ep === 'webgpu' && ++worker.failures >= GPU_MAX_FAILURES && this.workers.includes(worker)) {
        this.dropGpu(worker, err);
        this.startCpuWorker()
          .then(() => this.startMoreCpuWorkers())
          .catch(() => {});
      }
      throw err;
    } finally {
      this.release(worker);
    }
  }


  /**
   * job: { url, dataUrl?, w?, h?, sel, s1?, s2?, video? } -> { s1, s2, faces, aspect, ms, boxes? } | { skip } | { error, code }
   * `video`: the job is one video frame (see policy.videoParts); face boxes come back in `boxes`.
   */
  async analyze(job) {
    const t0 = performance.now();
    let img;
    try {
      img = await this.withFetchSlot(() => loadBitmap(job));
    } catch (err) {
      if (err instanceof SkipImage) return { skip: err.message };
      this.stats.errors++;
      return { error: err.message, code: err.code || 'decode' };
    }
    const t1 = performance.now();
    const aspect = img.w / img.h;
    const result = { s1: job.s1 ?? null, s2: job.s2 ?? null, faces: 0, aspect, ms: { load: t1 - t0, queue: 0, s1: 0, s2: 0 } };
    let bitmap = img.bitmap;
    try {
      let region = null;
      if (!result.s1) {
        // Stage 1 gets a copy: the original stays here in case Stage 2 needs it.
        const copy = await createImageBitmap(bitmap);
        const tq = performance.now();
        const r1 = await this.runOn(job.video ? PRIORITY_VIDEO : PRIORITY_STAGE1, { phase: 'stage1', bitmap: copy }, [copy]);
        result.ms.queue += performance.now() - tq - r1.ms;
        result.s1 = r1.s1;
        result.ms.s1 = r1.ms;
        region = r1.region;
      }
      const video = !!job.video;
      const need = video ? videoParts(result.s1, job.sel) : stage2Parts(result.s1, job.sel, result.s2);
      if (need) {
        const tq = performance.now();
        const r2 = await this.runOn(video ? PRIORITY_VIDEO : PRIORITY_STAGE2, { phase: 'stage2', bitmap, s1: result.s1, region, opts: { need, video } }, [bitmap]);
        bitmap = null; // transferred
        result.ms.queue += performance.now() - tq - r2.ms;
        result.s2 = { ...result.s2, ...r2.s2 };
        result.faces = r2.faces;
        if (r2.boxes) result.boxes = r2.boxes;
        result.ms.s2 = r2.ms;
      }
      recordTimings(this.stats, result);
      return result;
    } catch (err) {
      this.stats.errors++;
      return { error: err.message, code: 'engine' };
    } finally {
      bitmap?.close();
    }
  }

  status() {
    const layout = this.workers.map((w) => `${w.ep}${w.ep === 'wasm' ? `x${w.threads}` : ''}`).join(' + ');
    const startupMs = this.workers.map((w) => w.startupMs);
    return { workers: this.workers.length, layout, startupMs, starting: this.starting, failed: !!this.failed, gpu: this.gpuState, gpuError: this.gpuError, ...summarizeTimings(this.stats) };
  }
}

export function newTimings() {
  return { jobs: 0, s1jobs: 0, stage2: 0, s1ms: 0, s2ms: 0, errors: 0 };
}

export function recordTimings(stats, result) {
  stats.jobs++;
  if (result.ms.s1) {
    stats.s1jobs++;
    stats.s1ms += result.ms.s1;
  }
  if (result.ms.s2) {
    stats.stage2++;
    stats.s2ms += result.ms.s2;
  }
}

export function summarizeTimings(s) {
  return {
    jobs: s.jobs,
    stage2Share: s.jobs ? s.stage2 / s.jobs : 0,
    avgStage1Ms: s.s1jobs ? s.s1ms / s.s1jobs : 0,
    avgStage2Ms: s.stage2 ? s.s2ms / s.stage2 : 0,
    errors: s.errors,
  };
}
