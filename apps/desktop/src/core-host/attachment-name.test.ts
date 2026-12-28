import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { sanitizeBaseName, storedNameFor } from './attachment-name.js';

/**
 * Fix pass item 1: the UNIQUE-BY-CONTENT stored name for tool images (the
 * core-host writer). Same rule as the main process's `attachments.ts` —
 * the two writers must agree, or a stored reference would not resolve.
 */

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kleio-item1-'));
  tempDirs.push(dir);
  return dir;
}

/** A minimal but valid 1×1 PNG (the same bytes `attachments.test.ts` uses). */
function tinyPng(): Uint8Array {
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);
}

/** A minimal GIF89a with a 3×2 logical screen descriptor. */
function tinyGif(): Uint8Array {
  return new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x03, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00,
  ]);
}

describe('storedNameFor (fix pass item 1: unique by content)', () => {
  it('two DIFFERENT images with the same name get two different names', () => {
    const a = storedNameFor(tinyPng(), 'image.png');
    const b = storedNameFor(tinyGif(), 'image.png');
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(a).not.toBe(b);
  });

  it('identical bytes share ONE name (same content, same file)', () => {
    const a = storedNameFor(tinyPng(), 'image.png');
    const b = storedNameFor(tinyPng(), 'image.png');
    expect(a).toBe(b);
  });

  it('the sniffed extension appears exactly once — no double extension', () => {
    expect(storedNameFor(tinyPng(), 'image.png')).toMatch(/\.png$/);
    expect(storedNameFor(tinyPng(), 'image.png')).not.toMatch(/\.png\.png$/);
    expect(storedNameFor(tinyGif(), 'photo.gif')).toMatch(/\.gif$/);
    expect(storedNameFor(tinyGif(), 'photo.gif')).not.toMatch(/\.gif\.gif$/);
  });

  it('a name with a DIFFERENT extension keeps its own label (type is sniffed)', () => {
    // `photo.png` that is really a GIF: the name keeps its own label as a
    // stem, and the sniffed `.gif` is the extension — no DOUBLE extension
    // (`photo.png.gif` would be one; the stem `photo.png` is the label).
    const name = storedNameFor(tinyGif(), 'photo.png');
    expect(name).toBeDefined();
    expect(name).toMatch(/photo\.png\.gif$/);
    expect(name).not.toMatch(/\.gif\.gif$/);
  });

  it('undefined for bytes that are not an accepted image', () => {
    expect(storedNameFor(new Uint8Array([1, 2, 3]), 'x.png')).toBeUndefined();
    expect(storedNameFor(new TextEncoder().encode('not an image'), 'x.png')).toBeUndefined();
  });

  it('a path-like name can never escape the folder', () => {
    const name = storedNameFor(tinyPng(), '../../etc/passwd');
    expect(name).toBeDefined();
    expect(name).not.toContain('/');
    expect(name).not.toContain('..');
  });
});

describe('sanitizeBaseName (fix pass item 1)', () => {
  it('keeps an existing matching extension exactly once', () => {
    expect(sanitizeBaseName('image.png', '.png')).toBe('image.png');
    expect(sanitizeBaseName('screen.PNG', '.png')).toBe('screen.png');
  });

  it('falls back to "image" for an empty or junk name', () => {
    expect(sanitizeBaseName(undefined, '.png')).toBe('image.png');
    expect(sanitizeBaseName('...', '.png')).toBe('image.png');
  });
});
describe('storedNameFor writes real files (temp dir only)', () => {
  it('the two same-named images survive side by side, byte-for-byte', () => {
    const base = tempDir();
    const a = storedNameFor(tinyPng(), 'image.png');
    const b = storedNameFor(tinyGif(), 'image.png');
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    if (a === undefined || b === undefined) return;
    // Write through the same path the host uses, then read both back —
    // the overwrite bug is gone: both files exist, byte-for-byte.
    writeFileSync(join(base, a), tinyPng());
    writeFileSync(join(base, b), tinyGif());
    expect(readFileSync(join(base, a)).equals(Buffer.from(tinyPng()))).toBe(true);
    expect(readFileSync(join(base, b)).equals(Buffer.from(tinyGif()))).toBe(true);
  });
});
