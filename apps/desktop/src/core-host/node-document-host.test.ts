/**
 * Stage 4c-fix item 3: the killable worker test. A hostile file (a ZIP bomb)
 * must be refused by the extractor's rules, and a worker that never answers
 * must be KILLED at the time limit — the core host never freezes, no matter
 * how nasty the input.
 *
 * 4C fix item 3 (round 2): the timeout test now proves the KILL itself. It
 * points the host at a stub worker that NEVER answers (it ignores every
 * message), so the only possible outcome is the host's kill deadline firing:
 * the test expects EXACTLY `timeout` (with the killed-worker message), never
 * 'damaged' or 'no-text' — the old test's tolerant assertion accepted those
 * and proved nothing about the kill.
 */

import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { createNodeDocumentHost } from './node-document-host.js';
import { ensureCoreHostBundle } from './build-core-host.js';

/** The built worker's absolute path (the bundle is lock-guarded built once). */
const workerPath = join(ensureCoreHostBundle(), '..', 'document-parse-worker.cjs');

/** A worker that NEVER answers: it stays alive, ignores every message, and
 *  can only be ended by the host's kill — the timeout path's only input. */
function writeNeverAnsweringWorker(): string {
  const path = join(tmpdir(), `kleio-never-worker-${Date.now()}.cjs`);
  writeFileSync(
    path,
    [
      '// The never-answering parse worker (test fixture).',
      "// Reads nothing, posts nothing: the host's kill deadline is the only",
      '// outcome this worker can produce.',
      "require('node:worker_threads').parentPort?.on('message', () => {});",
      'setInterval(() => {}, 1000);',
      '',
    ].join('\n'),
    'utf8',
  );
  return path;
}

describe('node-document-host — the killable worker (stage 4c fix item 3)', () => {
  it('a hostile file over the decompressed cap is refused with the bomb rule', async () => {
    // Build a ZIP with one entry whose uncompressed size exceeds the cap.
    // The extractor's filter drops it before allocating bytes; the host
    // reports the classified failure. Note: fflate's zipSync uses compression
    // method 8 (deflate), which the extractor supports; a bomb is refused
    // when the entry's uncompressed size exceeds the cap.
    const { zipSync } = await import('fflate');
    const huge = new Uint8Array(1024 * 1024); // 1 MB, over the 64 KB cap
    const zipBytes = zipSync({ 'big.txt': huge }, { level: 6 as const });

    const host = createNodeDocumentHost({
      maxFileBytes: 20 * 1024 * 1024,
      maxDecompressedBytes: 64 * 1024, // 64 KB — the bomb is over this
      maxTimeMs: 10_000,
      workerPath,
    });

    const result = await host.read(zipBytes, { maxTextChars: 100_000 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      // The bomb rule refuses BEFORE allocating bytes; the reason is either
      // 'damaged' (corrupt container) or 'unsupported' (compression method).
      // fflate's zipSync with level 6 uses deflate (method 8), so the bomb
      // is refused as 'damaged' when the entry is over the cap.
      expect(['damaged', 'unsupported']).toContain(result.reason);
    }
  });

  it('a worker that never answers is killed and returns ONLY the timeout failure', async () => {
    // The kill path, proven: the host is pointed at a stub worker that NEVER
    // answers (it ignores every message), so the ONLY possible outcome is the
    // kill deadline firing — the test expects EXACTLY 'timeout' with the
    // killed-worker message. A 'damaged'/'no-text' answer here would mean the
    // stub answered (impossible) or the wrong worker ran (a bug); neither is
    // accepted any more.
    const neverWorkerPath = writeNeverAnsweringWorker();
    const bytes = new TextEncoder().encode('%PDF-1.4\nnever parsed\n');

    const host = createNodeDocumentHost({
      maxFileBytes: 20 * 1024 * 1024,
      maxDecompressedBytes: 64 * 1024 * 1024,
      maxTimeMs: 100, // 100 ms — the kill fires at 100 ms + 2 s slack
      workerPath: neverWorkerPath,
    });

    const result = await host.read(bytes, { maxTextChars: 100_000 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('timeout');
      expect(result.message).toBe(
        'the document parse exceeded its time limit (100 ms) and the worker was killed',
      );
    }
  });

  it('a normal document parses successfully in the worker', async () => {
    // A small plain-text document: the worker spawns, parses, and returns
    // the full text. This proves the worker path works end-to-end.
    const text = 'Hello, world! This is a test document.';
    const bytes = new TextEncoder().encode(text);

    const host = createNodeDocumentHost({
      maxFileBytes: 20 * 1024 * 1024,
      maxDecompressedBytes: 64 * 1024 * 1024,
      maxTimeMs: 10_000,
      workerPath,
    });

    const result = await host.read(bytes, { maxTextChars: 100_000 });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toBe(text);
      expect(result.complete).toBe(true);
      expect(result.kind).toBe('plain-text');
    }
  });
});
