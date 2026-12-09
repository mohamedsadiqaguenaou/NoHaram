// Message loop shared by the inference workers (worker.js on the CPU, worker-gpu.js on WebGPU):
// loads the pipeline, reports readiness, then answers Stage 1 / Stage 2 jobs from the pool.
import { Pipeline } from './pipeline.js';

/**
 * @param ort      onnxruntime-web module
 * @param options  { gpu, info }: gpu runs the GPU-capable models on WebGPU (see Pipeline.create);
 *                 info is reported to the pool when ready
 */
export function serve(ort, { gpu = false, info = {} }) {
  const ready = Pipeline.create(ort, (file) => new URL(`./models/${file}`, self.location.href).href, { gpu });

  ready.then(
    () => self.postMessage({ type: 'ready', ...info }),
    (err) => self.postMessage({ type: 'ready', error: String(err?.message || err) }),
  );

  // phase "stage1" (fast check), "stage2" (accurate check) or absent (whole cascade).
  self.onmessage = async (event) => {
    const { id, phase, bitmap, opts = {}, s1, region } = event.data;
    try {
      const pipeline = await ready;
      let result;
      if (phase === 'stage1') result = await pipeline.runStage1(bitmap, opts);
      else if (phase === 'stage2') result = await pipeline.runStage2(bitmap, s1, region, opts);
      else result = await pipeline.analyze(bitmap, opts);
      self.postMessage({ type: 'result', id, result });
    } catch (err) {
      self.postMessage({ type: 'result', id, error: String(err?.message || err) });
    } finally {
      bitmap?.close?.(); // free decoded pixels immediately (matters on low-memory phones)
    }
  };
}
