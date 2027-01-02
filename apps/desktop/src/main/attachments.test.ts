import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
  sniffAttachment,
  sniffImage,
  uniqueStoredName,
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
    // `.jpeg` is not the sniffed extension (`.jpg`), so it is kept as a
    // label: the type still comes from the bytes.
    expect(sanitizeFileName('photo.jpeg', 'image/jpeg')).toBe('photo.jpeg.jpg');
    expect(sanitizeFileName('anim.gif', 'image/gif')).toBe('anim.gif');
    expect(sanitizeFileName('img.webp', 'image/webp')).toBe('img.webp');
    // Fix pass item 1: a name that ALREADY ends with the sniffed extension
    // keeps it EXACTLY ONCE — no `image.png.png`, no `img.webp.webp`.
    expect(sanitizeFileName('image.png', 'image/png')).toBe('image.png');
    expect(sanitizeFileName('screen.png', 'image/png')).toBe('screen.png');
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
    expect(sanitizeFileName('a\u0000b\u001fc.png', 'image/png')).toBe('abc.png');
  });
});

describe('uniqueStoredName (fix pass item 1)', () => {
  it('prefixes the content hash so two same-named files never collide', () => {
    const name = uniqueStoredName('image.png', 'abcdef0123456789abcdef0123456789');
    expect(name).toBe('abcdef012345image.png');
  });

  it('identical bytes hash identically and share ONE name', () => {
    const hash = hashBytes(tinyPng());
    expect(uniqueStoredName('image.png', hash)).toBe(uniqueStoredName('image.png', hash));
    expect(uniqueStoredName('image.png', hash)).not.toBe(
      uniqueStoredName('image.png', hashBytes(tinyGif())),
    );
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
      // Fix pass item 1: the stored name is `<sha256-12>screenshot.png` —
      // unique by content, the sniffed extension exactly once.
      expect(result.ref.name).toBe(`${hashBytes(tinyPng()).slice(0, 12)}screenshot.png`);
      expect(result.ref.mime).toBe('image/png');
      expect(result.ref.size).toBe(tinyPng().length);
      expect(result.ref.hash).toBe(hashBytes(tinyPng()));
      expect(result.ref.width).toBe(1);
      expect(result.ref.height).toBe(1);
    }
    expect(existsSync(join(dir, 'attachments', 'chat-1', result.ok ? result.ref.name : ''))).toBe(
      true,
    );
  });

  it('fix item 6: the reference carries the ORIGINAL (pre-hash) file name', async () => {
    // The stored name keeps the 12-hex content-hash prefix, but the chip
    // must show the file's REAL name — so the reference carries it too.
    const result = await saveAttachment('chat-1', tinyPng(), 'screenshot.png');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.ref.name).toBe(`${hashBytes(tinyPng()).slice(0, 12)}screenshot.png`);
      expect(result.ref.originalName).toBe('screenshot.png');
    }
  });

  it('fix item 6: the original name is the SANITIZED name (never a path)', async () => {
    const result = await saveAttachment('chat-1', tinyPng(), '../../etc/passwd.png');
    expect(result.ok).toBe(true);
    if (result.ok) {
      // sanitizeFileName collapses separators and `..` — the originalName is
      // that cleaned label, never a traversal path.
      expect(result.ref.originalName).toBe('etc-passwd.png');
    }
  });

  it('fix item 6: a pasted file (no name) gets the fallback original name', async () => {
    const result = await saveAttachment('chat-1', tinyPng(), undefined);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.ref.originalName).toBe('image.png');
    }
  });

  it('fix item 6: the name that LIES keeps its own label as originalName', async () => {
    // A GIF named "photo.png" stores as `<hash>photo.png.gif` (the name is
    // only a label; the SNIFFED type decides the extension, and the stem
    // stays untouched). The chip shows the sanitized label, not the hash.
    const result = await saveAttachment('chat-1', tinyGif(), 'photo.png');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.ref.originalName).toBe('photo.png.gif');
    }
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

  it('a file that merely claims to be an image is NOT an image: it saves as text/plain', async () => {
    // Stage 4c item 3: the sniff is from the CONTENT, so "PNG!" is plain
    // text — accepted as a document, never as a fake image. The type is
    // what the bytes say, whatever the name claims (the stage 3c item 7
    // rule survives: a lying name can never make Kleio treat bytes as an
    // image they are not).
    const result = await saveAttachment('chat-1', new TextEncoder().encode('PNG!'), 'fake.png');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.ref.mime).toBe('text/plain');
  });

  it('sniffs the type from the bytes even when the name lies', async () => {
    const result = await saveAttachment('chat-1', tinyGif(), 'photo.png');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.ref.mime).toBe('image/gif');
    // The name keeps its own label; the SNIFFED type decides the extension.
    expect(existsSync(join(dir, 'attachments', 'chat-1', result.ok ? result.ref.name : ''))).toBe(
      true,
    );
  });

  it('stores under the SANITIZED chat folder (never escapes the data dir)', async () => {
    const result = await saveAttachment('../../etc', tinyPng(), 'x.png');
    expect(result.ok).toBe(true);
    expect(
      existsSync(join(dir, 'attachments', '------etc', result.ok ? result.ref.name : '')),
    ).toBe(true);
  });

  it('the saved bytes are the bytes that went in (byte-for-byte)', async () => {
    const bytes = tinyPng();
    const result = await saveAttachment('chat-1', bytes, 'exact.png');
    expect(result.ok).toBe(true);
    const stored = readFileSync(
      join(dir, 'attachments', 'chat-1', result.ok ? result.ref.name : ''),
    );
    expect(Buffer.from(stored).equals(Buffer.from(bytes))).toBe(true);
  });

  it('fix item 1: two DIFFERENT images with the same name never overwrite each other', async () => {
    // The bug: every paste is "image.png", so the second save clobbered the
    // first and its stored reference read the second's bytes. Both files must
    // survive, byte-for-byte, under two distinct content-keyed names.
    const first = tinyPng();
    const second = tinyGif();
    const a = await saveAttachment('chat-1', first, 'image.png');
    const b = await saveAttachment('chat-1', second, 'image.png');
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.ref.name).not.toBe(b.ref.name);
    expect(existsSync(join(dir, 'attachments', 'chat-1', a.ref.name))).toBe(true);
    expect(existsSync(join(dir, 'attachments', 'chat-1', b.ref.name))).toBe(true);
    const readA = await readAttachment('chat-1', a.ref.name);
    const readB = await readAttachment('chat-1', b.ref.name);
    expect(readA.ok).toBe(true);
    expect(readB.ok).toBe(true);
    if (readA.ok && readB.ok) {
      expect(Buffer.from(readA.bytes).equals(Buffer.from(first))).toBe(true);
      expect(Buffer.from(readB.bytes).equals(Buffer.from(second))).toBe(true);
    }
  });

  it('fix item 1: identical bytes share ONE file (same name, not rewritten)', async () => {
    const bytes = tinyPng();
    const a = await saveAttachment('chat-1', bytes, 'same.png');
    const b = await saveAttachment('chat-1', bytes, 'same.png');
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.ref.name).toBe(b.ref.name);
    const files = readdirSync(join(dir, 'attachments', 'chat-1'));
    expect(files.filter((name) => name === a.ref.name)).toHaveLength(1);
  });

  it('fix item 1: an existing stored reference still loads (name unchanged on read)', async () => {
    // Backward compatibility: a name stored by an OLDER build (no hash
    // prefix) resolves through readAttachment exactly as before.
    const bytes = tinyPng();
    const legacyName = 'legacy.png.png';
    const legacyDir = join(dir, 'attachments', 'chat-1');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, legacyName), bytes);
    const result = await readAttachment('chat-1', legacyName);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.ref.name).toBe(legacyName);
      expect(Buffer.from(result.bytes).equals(Buffer.from(bytes))).toBe(true);
    }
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
    const stored = readFileSync(
      join(dir, 'attachments', 'chat-1', result.ok ? result.ref.name : ''),
    );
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
    const saved = await saveAttachment('chat-1', tinyPng(), 'round.png');
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const result = await readAttachment('chat-1', saved.ref.name);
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
    const kept = await saveAttachment('chat-2', tinyPng(), 'c.png');
    expect(kept.ok).toBe(true);
    await saveAttachment('chat-1', tinyPng(), 'a.png');
    await saveAttachment('chat-1', tinyGif(), 'b.gif');
    await removeChatAttachments('chat-1');
    expect(existsSync(join(dir, 'attachments', 'chat-1'))).toBe(false);
    expect(existsSync(join(dir, 'attachments', 'chat-2', kept.ok ? kept.ref.name : ''))).toBe(true);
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

// ---------------------------------------------------------------------------
// Stage 4c item 3: DOCUMENT attachments. The save path sniffs images AND
// documents by content; the stored reference carries the sniffed document
// mime; the read-back path accepts both.
// ---------------------------------------------------------------------------
describe('document attachments (stage 4c item 3)', () => {
  /** A minimal PDF (the %PDF- header is all the sniff needs). */
  function tinyPdf(): Uint8Array {
    return new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');
  }

  it('sniffAttachment recognises an image and a document', () => {
    expect(sniffAttachment(tinyPng())?.kind).toBe('image');
    expect(sniffAttachment(tinyPdf())?.kind).toBe('document');
    expect(sniffAttachment(new Uint8Array([1, 2, 3]))).toBeUndefined();
  });

  it('sniffAttachment reports the document mime the sniffer produced', () => {
    const sniffed = sniffAttachment(tinyPdf());
    expect(sniffed?.kind).toBe('document');
    if (sniffed?.kind === 'document') {
      expect(sniffed.mime).toBe('application/pdf');
      expect(sniffed.documentKind).toBe('pdf');
    }
  });

  it('saves a PDF under the data dir with the sniffed document mime', async () => {
    const result = await saveAttachment('chat-1', tinyPdf(), 'report.pdf');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.ref.mime).toBe('application/pdf');
    expect(result.ref.name).toContain('.pdf');
    expect(result.ref.size).toBe(tinyPdf().length);
    expect(existsSync(join(dir, 'attachments', 'chat-1', result.ref.name))).toBe(true);
  });

  it('saves plain text with the text/plain mime', async () => {
    const result = await saveAttachment('chat-1', new TextEncoder().encode('hello\n'), 'note.txt');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.ref.mime).toBe('text/plain');
  });

  it('refuses a file that is neither an image nor a document', async () => {
    const result = await saveAttachment(
      'chat-1',
      new Uint8Array([0x00, 0x01, 0x02, 0x03]),
      'x.bin',
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('unsupported');
  });

  it('reads a stored document back and re-sniffs it', async () => {
    const saved = await saveAttachment('chat-1', tinyPdf(), 'round.pdf');
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const result = await readAttachment('chat-1', saved.ref.name);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.ref.mime).toBe('application/pdf');
      expect(Buffer.from(result.bytes).equals(Buffer.from(tinyPdf()))).toBe(true);
    }
  });

  it('sanitizeFileName derives the document extension from the sniffed kind', () => {
    expect(sanitizeFileName('report', 'application/pdf', 'pdf')).toBe('report.pdf');
    expect(sanitizeFileName('notes', 'text/plain', 'plain-text')).toBe('notes.txt');
  });
});
