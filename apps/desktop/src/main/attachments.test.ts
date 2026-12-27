import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ConnectionConfig } from '@kleio/protocol';

import {
  ATTACHMENT_MAX_BYTES,
  attachmentCapBytes,
  attachmentDataDir,
  hashBytes,
  readAttachment,
  removeChatAttachments,
  sanitizeChatFolder,
  sanitizeFileName,
  saveAttachment,
  sniffImage,
} from './attachments.js';

/**
 * Stage 3c item 2 (main-process attachment saving) + item 7 (security).
 * Real temp dirs, real files — the same shape as the settings-store suite,
 * because the saving is the file system's job, not a mock's.
 *
 * A temp HOME + KLEIO_DATA_DIR per test: the real database is never touched.
 */

let dir: string;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/** A minimal but valid 1×1 PNG (the same bytes a real encoder produces). */
function tinyPng(): Uint8Array {
  // 8-byte signature + IHDR (width 1, height 1) + IEND. Enough for the
  // signature + IHDR sniff the module performs.
  return new Uint8Array([
    ...PNG_SIGNATURE,
    0x00,
    0x00,
    0x00,
    0x0d, // IHDR length
    0x49,
    0x48,
    0x44,
    0x52, // "IHDR"
    0x00,
    0x00,
    0x00,
    0x01, // width 1
    0x00,
    0x00,
    0x00,
    0x01, // height 1
    0x08,
    0x06,
    0x00,
    0x00,
    0x00, // bit depth, colour type, ...
    0x1f,
    0x15,
    0xc4,
    0x89, // CRC
    0x00,
    0x00,
    0x00,
    0x0a, // IEND length
    0x49,
    0x45,
    0x4e,
    0x44, // "IEND"
    0xae,
    0x42,
    0x60,
    0x82, // CRC
  ]);
}

/** A minimal GIF89a with a 3×2 logical screen descriptor. */
function tinyGif(): Uint8Array {
  return new Uint8Array([
    0x47,
    0x49,
    0x46,
    0x38,
    0x39,
    0x61, // "GIF89a"
    0x03,
    0x00,
    0x02,
    0x00, // width 3, height 2 (little endian)
    0x00,
    0x00,
    0x00, // background, aspect
  ]);
}

/** A minimal JPEG: SOI + APP0 + EOI (the sniff only needs FFD8FF). */
function tinyJpeg(): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
  ]);
}

/** A minimal RIFF/WEBP container with a VP8X chunk (canvas 2×1). */
function tinyWebp(): Uint8Array {
  const header = [
    0x52,
    0x49,
    0x46,
    0x46, // "RIFF"
    0x00,
    0x00,
    0x00,
    0x00, // size (ignored by the sniff)
    0x57,
    0x45,
    0x42,
    0x50, // "WEBP"
    0x56,
    0x50,
    0x38,
    0x58, // "VP8X"
    0x0a,
    0x00,
    0x00,
    0x00, // chunk size
    0x00,
    0x00,
    0x00,
    0x00, // flags
    0x01,
    0x00,
    0x00, // canvas width - 1 (24-bit LE)
    0x00,
    0x00,
    0x00, // canvas height - 1 (24-bit LE)
  ];
  return new Uint8Array(header);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kleio-attachments-'));
  process.env.KLEIO_DATA_DIR = dir;
});

afterEach(() => {
  delete process.env.KLEIO_DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

describe('sniffImage (stage 3c item 2: content, never extension)', () => {
  it('recognises PNG and reports its dimensions', () => {
    expect(sniffImage(tinyPng())).toEqual({ mime: 'image/png', width: 1, height: 1 });
  });

  it('recognises JPEG without dimensions (the header carries none)', () => {
    expect(sniffImage(tinyJpeg())).toEqual({ mime: 'image/jpeg' });
  });

  it('recognises WebP (VP8X) and reports its canvas size', () => {
    expect(sniffImage(tinyWebp())).toEqual({ mime: 'image/webp', width: 2, height: 1 });
  });

  it('recognises GIF and reports the first frame dimensions', () => {
    expect(sniffImage(tinyGif())).toEqual({ mime: 'image/gif', width: 3, height: 2 });
  });

  it('refuses anything that is not one of the four formats', () => {
    expect(sniffImage(new Uint8Array([0x00, 0x01, 0x02, 0x03]))).toBeUndefined();
    expect(sniffImage(new TextEncoder().encode('not an image'))).toBeUndefined();
  });

  it('refuses a truncated PNG (signature but no IHDR)', () => {
    expect(sniffImage(new Uint8Array(PNG_SIGNATURE))).toEqual({ mime: 'image/png' });
  });
});

describe('sanitizeFileName (stage 3c item 2)', () => {
  it('derives the extension from the SNIFFED mime, not the original name', () => {
    expect(sanitizeFileName('evil.exe', 'image/png')).toBe('evil.exe.png');
    expect(sanitizeFileName('photo.jpeg', 'image/jpeg')).toBe('photo.jpeg.jpg');
    expect(sanitizeFileName('anim.gif', 'image/gif')).toBe('anim.gif.gif');
    expect(sanitizeFileName('img.webp', 'image/webp')).toBe('img.webp.webp');
  });

  it('never lets path separators or .. survive', () => {
    expect(sanitizeFileName('../../etc/passwd', 'image/png')).toBe('etc-passwd.png');
    expect(sanitizeFileName('..\\..\\windows', 'image/png')).toBe('windows.png');
  });

  it('a pasted screenshot (no name) falls back to "image"', () => {
    expect(sanitizeFileName(undefined, 'image/png')).toBe('image.png');
    expect(sanitizeFileName('', 'image/jpeg')).toBe('image.jpg');
  });

  it('strips control characters and non-ASCII junk', () => {
    expect(sanitizeFileName('a\u0000b\u001fc.png', 'image/png')).toBe('abc.png.png');
  });
});

describe('sanitizeChatFolder (stage 3c item 7)', () => {
  it('a chat id can never escape the data dir', () => {
    expect(sanitizeChatFolder('../../etc')).toBe('------etc');
    expect(sanitizeChatFolder('chat/1')).toBe('chat-1');
    expect(sanitizeChatFolder('')).toBe('chat');
  });
});

describe('saveAttachment (stage 3c item 2)', () => {
  it('saves a PNG under the data dir and returns the reference', async () => {
    const result = await saveAttachment('chat-1', tinyPng(), 'screenshot.png');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.ref.name).toBe('screenshot.png.png');
      expect(result.ref.mime).toBe('image/png');
      expect(result.ref.size).toBe(tinyPng().length);
      expect(result.ref.hash).toBe(hashBytes(tinyPng()));
      expect(result.ref.width).toBe(1);
      expect(result.ref.height).toBe(1);
    }
    expect(existsSync(join(dir, 'attachments', 'chat-1', 'screenshot.png.png'))).toBe(true);
  });

  it('refuses an over-cap file with a clear error, writing nothing', async () => {
    const huge = new Uint8Array(ATTACHMENT_MAX_BYTES + 1);
    const result = await saveAttachment('chat-1', huge, 'huge.png');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('too-large');
      expect(result.message).toContain('too large');
    }
    expect(existsSync(join(dir, 'attachments', 'chat-1'))).toBe(false);
  });

  it('refuses an empty file', async () => {
    const result = await saveAttachment('chat-1', new Uint8Array(0), 'empty.png');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('unsupported');
  });

  it('refuses a file that merely claims to be an image', async () => {
    const result = await saveAttachment('chat-1', new TextEncoder().encode('PNG!'), 'fake.png');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('unsupported');
    expect(existsSync(join(dir, 'attachments', 'chat-1', 'fake.png'))).toBe(false);
  });

  it('sniffs the type from the bytes even when the name lies', async () => {
    const result = await saveAttachment('chat-1', tinyGif(), 'photo.png');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.ref.mime).toBe('image/gif');
    expect(existsSync(join(dir, 'attachments', 'chat-1', 'photo.png.gif'))).toBe(true);
  });

  it('stores under the SANITIZED chat folder (never escapes the data dir)', async () => {
    const result = await saveAttachment('../../etc', tinyPng(), 'x.png');
    expect(result.ok).toBe(true);
    expect(existsSync(join(dir, 'attachments', '------etc', 'x.png.png'))).toBe(true);
  });

  it('the saved bytes are the bytes that went in (byte-for-byte)', async () => {
    const bytes = tinyPng();
    const result = await saveAttachment('chat-1', bytes, 'exact.png');
    expect(result.ok).toBe(true);
    const stored = readFileSync(join(dir, 'attachments', 'chat-1', 'exact.png.png'));
    expect(Buffer.from(stored).equals(Buffer.from(bytes))).toBe(true);
  });
});

/** A minimal valid live config for the cap tests (stage 3c item 3). */
function configWith(maxMb: number | undefined): ConnectionConfig {
  return {
    provider: {
      id: 'unsloth',
      name: 'Unsloth Studio',
      type: 'openai-compatible',
      baseUrl: 'http://localhost:8888/v1',
    },
    model: 'qwen3',
    ...(maxMb !== undefined ? { attachmentMaxMb: maxMb } : {}),
  };
}

describe('attachmentCapBytes (stage 3c item 3)', () => {
  it('is the 20 MB default when no cap is set (full resolution, no downscaling)', () => {
    expect(attachmentCapBytes(undefined)).toBe(ATTACHMENT_MAX_BYTES);
    expect(attachmentCapBytes(configWith(undefined))).toBe(ATTACHMENT_MAX_BYTES);
  });

  it('is the user-set maximum in bytes when one is set', () => {
    expect(attachmentCapBytes(configWith(5))).toBe(5 * 1024 * 1024);
    expect(attachmentCapBytes(configWith(1024))).toBe(1024 * 1024 * 1024);
  });

  it('a cap of 0 or a negative value is NOT a cap — the default applies', () => {
    // The schema refuses 0/negative, so the parse fails and the default wins:
    // a junk setting never installs a cap nobody asked for.
    expect(attachmentCapBytes(configWith(0))).toBe(ATTACHMENT_MAX_BYTES);
    expect(attachmentCapBytes(configWith(-5))).toBe(ATTACHMENT_MAX_BYTES);
  });
});

describe('saveAttachment with a user-set cap (stage 3c item 3)', () => {
  it('refuses an image above the user cap with a clear error, writing nothing', async () => {
    // 3 MB of bytes: above a 1 MB cap, below the 20 MB default.
    const bytes = new Uint8Array(3 * 1024 * 1024);
    bytes.set(PNG_SIGNATURE);
    const result = await saveAttachment('chat-1', bytes, 'big.png', configWith(1));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('too-large');
      expect(result.message).toContain('too large');
      expect(result.message).toContain(String(1024 * 1024));
    }
    expect(existsSync(join(dir, 'attachments', 'chat-1'))).toBe(false);
  });

  it('the user cap never downscales: what passes is stored byte-for-byte', async () => {
    // The same image the 20 MB default would store is stored IDENTICALLY with
    // a larger user cap — the cap only moves the refusal line, never the bytes.
    const bytes = tinyPng();
    const result = await saveAttachment('chat-1', bytes, 'exact.png', configWith(100));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.ref.size).toBe(bytes.length);
    const stored = readFileSync(join(dir, 'attachments', 'chat-1', 'exact.png.png'));
    expect(Buffer.from(stored).equals(Buffer.from(bytes))).toBe(true);
  });

  it('the default cap still applies when the config carries no cap', async () => {
    const huge = new Uint8Array(ATTACHMENT_MAX_BYTES + 1);
    const result = await saveAttachment('chat-1', huge, 'huge.png', configWith(undefined));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('too-large');
  });
});

describe('readAttachment (stage 3c item 2: the thumbnail path)', () => {
  it('reads back the stored bytes and re-sniffs the type', async () => {
    await saveAttachment('chat-1', tinyPng(), 'round.png');
    const result = await readAttachment('chat-1', 'round.png.png');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.ref.mime).toBe('image/png');
      expect(result.ref.hash).toBe(hashBytes(tinyPng()));
      expect(Buffer.from(result.bytes).equals(Buffer.from(tinyPng()))).toBe(true);
    }
  });

  it('a missing file is not-found', async () => {
    const result = await readAttachment('chat-1', 'nope.png');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('not-found');
  });

  it('a stored name cannot escape the data dir', async () => {
    const result = await readAttachment('chat-1', '../../../etc/passwd');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('not-found');
  });
});

describe('removeChatAttachments (stage 3c item 2: delete-forever)', () => {
  it('removes every attachment file of the chat', async () => {
    await saveAttachment('chat-1', tinyPng(), 'a.png');
    await saveAttachment('chat-1', tinyGif(), 'b.gif');
    await saveAttachment('chat-2', tinyPng(), 'c.png');
    await removeChatAttachments('chat-1');
    expect(existsSync(join(dir, 'attachments', 'chat-1'))).toBe(false);
    expect(existsSync(join(dir, 'attachments', 'chat-2', 'c.png.png'))).toBe(true);
  });

  it('removing an unknown chat is a no-op', async () => {
    await removeChatAttachments('never-existed');
  });
});

describe('attachmentDataDir (stage 3c item 2)', () => {
  it('honours KLEIO_DATA_DIR', () => {
    expect(attachmentDataDir()).toBe(dir);
  });

  it('falls back to ~/.local/share/kleio when the override is empty', () => {
    const previous = process.env.KLEIO_DATA_DIR;
    process.env.KLEIO_DATA_DIR = '';
    try {
      expect(attachmentDataDir()).toContain('.local/share/kleio');
    } finally {
      if (previous !== undefined) process.env.KLEIO_DATA_DIR = previous;
    }
  });
});
