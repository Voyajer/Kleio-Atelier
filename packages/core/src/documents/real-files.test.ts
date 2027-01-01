/**
 * Stage 4C FIX item 1: the REAL fixture files in `Test Files/` (committed
 * unchanged — real producers: LibreOffice, python-docx, python-pptx,
 * openpyxl, reportlab). The hand-built fixtures in the other suites matched
 * the hand-written parsers too easily: on these files every PDF came back as
 * a "scan" and ordinary docx/pptx/xlsx/odt/ods were refused. These tests run
 * the production extraction pipeline over the real bytes and expect the
 * "Read success from <program> <format>" line that each file carries inside.
 *
 * Rules honoured:
 *  - the fixtures are read from the repo (never a real user document);
 *  - when the folder is missing or empty the suite STOPS with an honest
 *    message (the task's rule), it does not silently pass;
 *  - `scanned-ocr.pdf` carries its line only as a PICTURE: it must come back
 *    as the classified `no-text` failure, never guessed text.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { sniffImageMime } from '../tools/image-detect.js';
import { extractDocument, type ExtractorOptions } from './extract.js';

/** The fixture folder (the repo's `Test Files/`), resolved from this file:
 *  packages/core/src/documents → repo root is four levels up. */
const FIXTURE_DIR = resolve(__dirname, '../../../../Test Files');

/** Every fixture must be there — stop honestly when the folder is missing. */
if (!existsSync(FIXTURE_DIR)) {
  throw new Error(`the fixture folder is missing: ${FIXTURE_DIR} — the real-file tests cannot run`);
}
const fixtureNames = readdirSync(FIXTURE_DIR);
if (fixtureNames.length === 0) {
  throw new Error(`the fixture folder is empty: ${FIXTURE_DIR} — the real-file tests cannot run`);
}

/** Read one fixture's bytes (the fixtures are the committed test files). */
function fixtureBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURE_DIR, name)));
}

const options: ExtractorOptions = {
  maxDecompressedBytes: 64 * 1024 * 1024,
  maxTimeMs: 10_000,
  now: () => Date.now(),
};

/** The success line each real fixture carries inside, and the kind expected. */
const DOCUMENT_FIXTURES: ReadonlyArray<{ file: string; line: string; kind: string }> = [
  { file: 'libreoffice-pdf.pdf', line: 'Read success from LibreOffice PDF', kind: 'pdf' },
  { file: 'reportlab-pdf.pdf', line: 'Read success from ReportLab PDF', kind: 'pdf' },
  { file: 'libreoffice-docx.docx', line: 'Read success from LibreOffice DOCX', kind: 'docx' },
  { file: 'python-docx.docx', line: 'Read success from python-docx DOCX', kind: 'docx' },
  { file: 'libreoffice-pptx.pptx', line: 'Read success from LibreOffice PPTX', kind: 'pptx' },
  { file: 'python-pptx.pptx', line: 'Read success from python-pptx PPTX', kind: 'pptx' },
  { file: 'libreoffice-xlsx.xlsx', line: 'Read success from LibreOffice XLSX', kind: 'xlsx' },
  { file: 'openpyxl-xlsx.xlsx', line: 'Read success from openpyxl XLSX', kind: 'xlsx' },
  { file: 'libreoffice-odt.odt', line: 'Read success from LibreOffice ODT', kind: 'odt' },
  { file: 'libreoffice-ods.ods', line: 'Read success from LibreOffice ODS', kind: 'ods' },
  { file: 'libreoffice-odp.odp', line: 'Read success from LibreOffice ODP', kind: 'odp' },
];

describe('real fixture files — every document returns its "Read success from ..." line', () => {
  for (const fixture of DOCUMENT_FIXTURES) {
    it(`${fixture.file} extracts as ${fixture.kind} and carries "${fixture.line}"`, async () => {
      // The pipeline is async (4C fix item 3: the host parses in its worker).
      const result = await extractDocument(fixtureBytes(fixture.file), options);
      expect('kind' in result, `expected an extraction, got: ${JSON.stringify(result)}`).toBe(true);
      if ('kind' in result) {
        expect(result.kind).toBe(fixture.kind);
        expect(result.text).toContain(fixture.line);
      }
    });
  }
});

describe('real fixture files — the scan and the unsupported zip', () => {
  it('scanned-ocr.pdf reports no-text (its line exists only as a picture)', async () => {
    const result = await extractDocument(fixtureBytes('scanned-ocr.pdf'), options);
    expect('kind' in result).toBe(false);
    if (!('kind' in result)) {
      expect(result.reason).toBe('no-text');
      expect(result.message).toMatch(/no (extractable )?text/i);
    }
  });

  it('ZippedTest.zip is refused as unsupported, with a message that says so', async () => {
    const result = await extractDocument(fixtureBytes('ZippedTest.zip'), options);
    expect('kind' in result).toBe(false);
    if (!('kind' in result)) {
      expect(result.reason).toBe('unsupported');
      expect(result.message).toMatch(/zip/i);
    }
  });
});

describe('real fixture files — the PNG attaches as an image', () => {
  // The attachment boundary (`apps/desktop/src/main/attachments.ts`
  // `sniffAttachment`) sniffs images FIRST with this same magic-byte table
  // (`packages/core/src/tools/image-detect.ts`, the core-side copy that the
  // module documents as kept in sync); an image hit attaches as an image and
  // never reaches the document path.
  it('TestPNG.png sniffs as image/png (the attachment boundary)', () => {
    expect(sniffImageMime(fixtureBytes('TestPNG.png'))).toBe('image/png');
  });
});
