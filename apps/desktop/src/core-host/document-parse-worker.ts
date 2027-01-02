/**
 * Stage 4c-fix item 3: the KILLABLE parse worker. The host
 * (`node-document-host.ts`) runs every document parse in one of these, so a
 * slow or hostile file cannot freeze the core host — it is terminated at the
 * time limit, and the host returns the classified `timeout` failure.
 *
 * The worker is a separate entry point (`out/core-host/document-parse-worker.cjs`)
 * built from this file by `vite.config.core-host.ts`. It receives a single
 * `{id, operation, bytes, ...}` message, calls the core extractor
 * (`createDocumentExtractor`), and posts back `{id, result}` — or the host
 * never hears back and kills it.
 *
 * Why a worker and not an async boundary in-process: the extractor is
 * synchronous (the core's design — pure logic, no I/O), and a synchronous
 * parse of a crafted file can block the event loop indefinitely even with a
 * deadline check between steps. Only a separate thread gives a real kill.
 */

import { parentPort } from 'node:worker_threads';

import type {
  DocumentFullResult,
  DocumentLimits,
  DocumentMapEntry,
  DocumentKind,
  DocumentPartResult,
  DocumentFailure,
  DocumentHost,
} from '@kleio/core';
import { createDocumentExtractor } from '@kleio/core';

interface WorkerRequest {
  id: number;
  operation: 'read' | 'readPart' | 'map' | 'limits';
  bytes?: Uint8Array;
  options?: {
    maxTextChars?: number;
    part?: number;
  };
}

type WorkerResponseResult =
  | DocumentFullResult
  | DocumentPartResult
  | DocumentFailure
  | { ok: true; kind: DocumentKind; map: DocumentMapEntry[] }
  | DocumentLimits;

interface WorkerResponse {
  id: number;
  result: WorkerResponseResult;
}

/**
 * The shared extractor instance (limits + clock). One worker serves many
 * parse requests; the extractor is stateless, so one instance is enough.
 */
let extractor: DocumentHost | undefined;

function getExtractor(): DocumentHost {
  if (extractor === undefined) {
    // The limits and clock are injected by the host at spawn time through
    // environment variables (KLEIO_DOC_MAX_DECOMPRESSED, KLEIO_DOC_MAX_TIME_MS).
    const maxDecompressed = Number(process.env.KLEIO_DOC_MAX_DECOMPRESSED ?? 64 * 1024 * 1024);
    const maxTime = Number(process.env.KLEIO_DOC_MAX_TIME_MS ?? 10_000);
    extractor = createDocumentExtractor({
      maxDecompressedBytes: maxDecompressed,
      maxTimeMs: maxTime,
      now: () => Date.now(),
    });
  }
  return extractor;
}

if (parentPort !== null) {
  parentPort.on('message', async (message: unknown) => {
    const request = message as WorkerRequest;
    const host = getExtractor();

    let result: WorkerResponseResult;
    try {
      switch (request.operation) {
        case 'read': {
          if (request.bytes === undefined || request.options?.maxTextChars === undefined) {
            result = { ok: false, reason: 'damaged', message: 'missing bytes or maxTextChars' };
            break;
          }
          result = await host.read(request.bytes, {
            maxTextChars: request.options.maxTextChars,
            ...(request.options.part !== undefined ? { part: request.options.part } : {}),
          });
          break;
        }
        case 'readPart': {
          if (request.bytes === undefined || request.options?.part === undefined) {
            result = { ok: false, reason: 'damaged', message: 'missing bytes or part' };
            break;
          }
          result = await host.readPart(request.bytes, request.options.part, {
            maxTextChars: request.options.maxTextChars ?? 100_000,
          });
          break;
        }
        case 'map': {
          if (request.bytes === undefined) {
            result = { ok: false, reason: 'damaged', message: 'missing bytes' };
            break;
          }
          result = await host.map(request.bytes);
          break;
        }
        case 'limits': {
          result = host.limits();
          break;
        }
      }
    } catch (error) {
      result = {
        ok: false,
        reason: 'io',
        message: error instanceof Error ? error.message : String(error),
      };
    }

    parentPort?.postMessage({ id: request.id, result } satisfies WorkerResponse);
  });
}
