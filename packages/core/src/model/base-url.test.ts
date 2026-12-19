import { describe, expect, it } from 'vitest';

import {
  V1_SUFFIX,
  alternativeBaseUrl,
  baseUrlCandidates,
  isMissingRoute,
  stripTrailingSlash,
  withV1,
  withoutV1,
} from './base-url.js';

/**
 * Stage 1.6 item 3 — the address arithmetic on its own.
 *
 * The rule is "one retry, `/v1` added or removed, nothing else". These tests pin
 * the parts that make that true: the candidate list is at most two long, the
 * alternative is undefined exactly when there is nothing to try, and 404 is the
 * ONLY status that triggers a retry.
 */
describe('base URL candidates (item 3)', () => {
  /**
   * `/v1` FIRST when the user typed no suffix.
   *
   * Changed from "the typed address first" because of the real-server chat 404:
   * a server whose `/models` answers at BOTH the root and `/v1` but whose chat
   * lives ONLY under `/v1` (Unsloth Studio) resolves to the root under the old
   * order, and a chat built from the root 404s forever. The typed address is
   * still tried — second — and still wins when `/v1` 404s, which is what keeps
   * a root-only server (plain llama.cpp) working.
   */
  it('offers the /v1 form first and the typed address second', () => {
    expect(baseUrlCandidates('http://localhost:8888')).toEqual([
      'http://localhost:8888/v1',
      'http://localhost:8888',
    ]);
  });

  it('offers the typed address first and the root form second when /v1 was typed', () => {
    expect(baseUrlCandidates('http://localhost:8888/v1')).toEqual([
      'http://localhost:8888/v1',
      'http://localhost:8888',
    ]);
  });

  it('still tries BOTH addresses for a base typed without /v1 — the order, not the set, changed', () => {
    // The guarantee that matters: whichever form the server serves, it is tried.
    for (const base of ['http://x', 'http://x/v1']) {
      expect(baseUrlCandidates(base)).toHaveLength(2);
      expect(baseUrlCandidates(base)).toContain('http://x');
      expect(baseUrlCandidates(base)).toContain('http://x/v1');
    }
  });

  it('never offers more than two addresses — there is no candidate list to grow', () => {
    for (const base of [
      'http://x',
      'http://x/',
      'http://x/v1',
      'http://x/v1/',
      'http://x:8888/api',
      'http://x/openai',
      'http://x/api/v1',
    ]) {
      expect(baseUrlCandidates(base).length).toBeLessThanOrEqual(2);
    }
  });

  it('never offers /api, /openai or /api/v1 — only the /v1 suffix is tried', () => {
    // The bug this replaces was "guess other paths". Guessing is not the fix.
    for (const base of ['http://x', 'http://x/v1']) {
      const candidates = baseUrlCandidates(base);
      for (const candidate of candidates) {
        expect(candidate).not.toMatch(/\/api/);
        expect(candidate).not.toMatch(/openai/i);
      }
    }
  });

  it('tolerates trailing slashes without producing a duplicate candidate', () => {
    // `http://x/v1/` and `http://x/v1` are the same address; probing both would
    // be the "retry twice" the requirement forbids.
    expect(baseUrlCandidates('http://x/v1/')).toEqual(['http://x/v1', 'http://x']);
    expect(stripTrailingSlash('http://x/v1///')).toBe('http://x/v1');
  });

  it('offers nothing to try when the address IS the alternative already', () => {
    // Stripping /v1 from the literal `/v1` would leave an empty string, which is
    // not an address. undefined is what stops the caller retrying.
    expect(alternativeBaseUrl('/v1')).toBeUndefined();
    expect(alternativeBaseUrl('http://x/v1/v1')).toBe('http://x/v1');
    expect(withV1('http://x/v1')).toBe('http://x/v1');
    expect(withoutV1('http://x')).toBe('http://x');
    expect(V1_SUFFIX).toBe('/v1');
  });

  it('retries only on 404 — every other failure has a different meaning', () => {
    // 401/403: the key was refused. 429: busy. 5xx: a server failure. 400 and
    // friends: the request itself. None of them mean "wrong address".
    expect(isMissingRoute(404)).toBe(true);
    for (const status of [200, 301, 400, 401, 403, 405, 429, 500, 502, 503]) {
      expect(isMissingRoute(status)).toBe(false);
    }
  });
});
