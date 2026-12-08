import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { scanProject } from './scanner.mjs';

if (!isMainThread && parentPort) {
  (async () => {
    try {
      const graph = await scanProject(workerData.root, workerData.opts);
      parentPort.postMessage({ ok: true, graph });
    } catch (err) {
      parentPort.postMessage({
        ok: false,
        error: {
          message: err?.message || String(err),
          code: err?.code,
          statusCode: err?.statusCode,
        },
      });
    }
  })();
}

/**
 * Runs scanProject in a dedicated Node Worker thread so synchronous TypeScript AST/TypeChecker
 * passes never block the HTTP server, SSE stream, or live proxy event loop.
 */
export function startScanWorker(root, opts = {}) {
  let worker = null;
  let settled = false;
  let abortFn = null;

  const promise = new Promise((resolve, reject) => {
    try {
      worker = new Worker(new URL('./scan-worker.mjs', import.meta.url), {
        workerData: { root, opts },
      });
    } catch {
      // Fallback to in-process scan if worker creation is unavailable in a restricted runtime.
      scanProject(root, opts).then(resolve, reject);
      return;
    }

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      const w = worker;
      worker = null;
      if (w) w.terminate().catch(() => {});
      fn(val);
    };

    abortFn = () => {
      const err = new Error('Scan cancelled');
      err.code = 'SCAN_CANCELLED';
      finish(reject, err);
    };

    worker.on('message', (msg) => {
      if (msg?.ok) {
        finish(resolve, msg.graph);
      } else {
        const err = new Error(msg?.error?.message || 'AST scan worker failed');
        if (msg?.error?.code) err.code = msg.error.code;
        if (Number.isInteger(msg?.error?.statusCode)) err.statusCode = msg.error.statusCode;
        finish(reject, err);
      }
    });

    worker.on('error', (err) => finish(reject, err));
    worker.on('exit', (code) => {
      if (!settled) {
        finish(reject, new Error(`AST scan worker exited unexpectedly (code ${code})`));
      }
    });
  });

  return {
    promise,
    cancel() {
      if (abortFn) abortFn();
    },
  };
}
