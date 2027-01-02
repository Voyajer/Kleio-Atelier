/**
 * The REAL document host — the desktop side of the injected `DocumentHost`
 * boundary (the same shape as `FsHost` and `PtyHost`, decisions 008/011/017).
 *
 * The core owns the extraction LOGIC (`packages/core/src/documents/`);
 * the host injects the one thing core cannot do itself: the clock. Parsing
 * uses pinned, maintained libraries (fflate, fast-xml-parser, pdf.js) and
 * every limit (file size, decompressed size, time) is enforced by the core's
 * extractor.
 *
 * Stage 4c-fix item 3: EVERY parse runs in a KILLABLE worker thread
 * (`document-parse-worker.cjs`, built from `document-parse-worker.ts`). A
 * slow or hostile file is terminated at the time limit and the host returns
 * the classified `timeout` failure — the core host never freezes, no matter
 * how nasty the input. The worker is spawned lazily per parse and killed
 * after `maxTimeMs + slack`; the extractor's own deadline checks remain as
 * a second layer (they bound the ZIP/OOXML walks; the worker kill bounds
 * everything, including a pdf.js parse that ignores the deadline).
 */

import { Worker } from 'node:worker_threads';

import type {
  DocumentHost,
  DocumentFullResult,
  DocumentPartResult,
  DocumentFailure,
  DocumentLimits,
  DocumentKind,
  DocumentMapEntry,
} from '@kleio/core';

/** The slack over `maxTimeMs` the worker kill waits before giving up. */
const WORKER_KILL_SLACK_MS = 2_000;

/** The result the worker posts back (mirrors document-parse-worker.ts). */
interface WorkerResponse {
  id: number;
  result:
    | DocumentFullResult
    | DocumentPartResult
    | DocumentFailure
    | { ok: true; kind: DocumentKind; map: DocumentMapEntry[] }
    | DocumentLimits;
}

/**
 * Run ONE parse operation in a worker, bounded by the time limit. Resolves
 * the worker's result; rejects with a classified `timeout` failure when the
 * worker does not answer in time (it is terminated), or an `io` failure when
 * the worker crashes.
 */
async function runInWorker(
  workerPath: string,
  operation: 'read' | 'readPart' | 'map' | 'limits',
  bytes: Uint8Array | undefined,
  options: { maxTextChars?: number; part?: number } | undefined,
  maxTimeMs: number,
  maxDecompressedBytes: number,
): Promise<WorkerResponse['result']> {
  return new Promise<WorkerResponse['result']>((resolve, reject) => {
    const worker = new Worker(workerPath, {
      env: {
        ...process.env,
        KLEIO_DOC_MAX_DECOMPRESSED: String(maxDecompressedBytes),
        KLEIO_DOC_MAX_TIME_MS: String(maxTimeMs),
      },
    });

    let settled = false;
    const finish = (result: WorkerResponse['result']): void => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      void worker.terminate();
      resolve(result);
    };

    // The kill: when the deadline passes, terminate the worker and return the
    // classified timeout failure. The worker cannot be asked to stop — a
    // synchronous parse inside it may never yield — so termination IS the
    // timeout mechanism.
    const killTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void worker.terminate().then(() => {
        reject({
          ok: false,
          reason: 'timeout',
          message: `the document parse exceeded its time limit (${String(maxTimeMs)} ms) and the worker was killed`,
        });
      });
    }, maxTimeMs + WORKER_KILL_SLACK_MS);

    worker.on('message', (message: unknown) => {
      const response = message as WorkerResponse;
      if (typeof response === 'object' && response !== null && 'id' in response) {
        finish(response.result);
      }
    });

    worker.on('error', (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      void worker.terminate();
      reject({
        ok: false,
        reason: 'io',
        message: `the parse worker failed: ${error.message}`,
      });
    });

    worker.on('exit', (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      reject({
        ok: false,
        reason: 'io',
        message: `the parse worker exited unexpectedly (code ${String(code)})`,
      });
    });

    worker.postMessage({
      id: 1,
      operation,
      ...(bytes !== undefined ? { bytes } : {}),
      ...(options !== undefined ? { options } : {}),
    });
  });
}

/**
 * Create the real document host. `maxFileBytes` is the file-size cap the
 * CALLER enforces before reading (the fs boundary reads at most this much);
 * the host reports it so the caller can refuse with an honest number.
 */
export function createNodeDocumentHost(options: {
  maxFileBytes: number;
  maxDecompressedBytes: number;
  maxTimeMs: number;
  workerPath: string;
}): DocumentHost {
  const maxDecompressedBytes = options.maxDecompressedBytes;
  const maxTimeMs = options.maxTimeMs;

  // The worker path is injected by the caller (index.ts) as an absolute path
  // resolved against the built bundle's directory. In tests, the caller can
  // point at the built worker directly.
  const workerPath = options.workerPath;
  if (workerPath === undefined) {
    throw new Error(
      'createNodeDocumentHost requires options.workerPath (the absolute path to the built worker)',
    );
  }

  return {
    limits(): DocumentLimits {
      return {
        maxFileBytes: options.maxFileBytes,
        maxDecompressedBytes,
        maxTimeMs,
      };
    },
    async read(
      bytes: Uint8Array,
      readOptions: { maxTextChars: number; part?: number },
    ): Promise<DocumentFullResult | DocumentFailure> {
      try {
        return (await runInWorker(
          workerPath,
          'read',
          bytes,
          {
            maxTextChars: readOptions.maxTextChars,
            ...(readOptions.part !== undefined ? { part: readOptions.part } : {}),
          },
          maxTimeMs,
          maxDecompressedBytes,
        )) as DocumentFullResult | DocumentFailure;
      } catch (error) {
        return error as DocumentFailure;
      }
    },
    async readPart(
      bytes: Uint8Array,
      part: number,
      partOptions: { maxTextChars: number },
    ): Promise<DocumentPartResult | DocumentFailure> {
      try {
        return (await runInWorker(
          workerPath,
          'readPart',
          bytes,
          { maxTextChars: partOptions.maxTextChars, part },
          maxTimeMs,
          maxDecompressedBytes,
        )) as DocumentPartResult | DocumentFailure;
      } catch (error) {
        return error as DocumentFailure;
      }
    },
    async map(
      bytes: Uint8Array,
    ): Promise<{ ok: true; kind: DocumentKind; map: DocumentMapEntry[] } | DocumentFailure> {
      try {
        return (await runInWorker(
          workerPath,
          'map',
          bytes,
          undefined,
          maxTimeMs,
          maxDecompressedBytes,
        )) as
          | {
              ok: true;
              kind: DocumentKind;
              map: DocumentMapEntry[];
            }
          | DocumentFailure;
      } catch (error) {
        return error as DocumentFailure;
      }
    },
  };
}
