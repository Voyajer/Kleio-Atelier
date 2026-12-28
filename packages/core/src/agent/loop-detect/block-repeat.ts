/**
 * Block repeat detector for Kleio's loop detection system (STAGE-3.md item 1).
 *
 * Detects lines and paragraphs that are normalized (trim, lowercase, collapse
 * whitespace), hashed, and flagged when the same block appears 3 or more times
 * in a window or a cycle of 2 to 5 blocks repeats. Checked every few hundred
 * characters, not per token. Fenced code and tables use higher limits.
 */

/** Result of running the block repeat detector on text. */
export type BlockRepeatVerdict =
  | { ok: true }
  | { ok: false; kind: 'block-repeat'; evidence: string; blockCount: number; startIndex: number };

/** A normalized block with its hash and position. */
interface BlockEntry {
  hash: string;
  normalized: string;
  startIndex: number;
  endIndex: number;
  /** Whether this block is inside fenced code or a table. */
  inSpecialContext: boolean;
}

/** Configuration for the block repeat detector. */
export interface BlockRepeatConfig {
  /** Minimum occurrences to flag the same block (default 4). */
  minOccurrences: number;
  /** Minimum cycle length for A-B-A-B patterns (default 2). */
  minCycleLength: number;
  /** Maximum cycle length for A-B-A-B patterns (default 5). */
  maxCycleLength: number;
  /** Window size in characters to check (default 500). */
  windowSize: number;
  /** How often to check (every N characters, default 300). */
  checkInterval: number;
  /** Higher threshold for code blocks and tables. */
  specialContextThreshold: number;
  /** Must cover at least this many characters for groups of 1-8 lines. */
  minCharacterCoverage: number;
  /** Single characters and punctuation runs need this many characters. */
  singleCharThreshold: number;
}

/** Default configuration with sensible defaults from STAGE-3.md. */
export const DEFAULT_BLOCK_REPEAT_CONFIG: BlockRepeatConfig = {
  minOccurrences: 4, // Must repeat at least 4 times
  minCycleLength: 2,
  maxCycleLength: 5,
  windowSize: 500,
  checkInterval: 300,
  specialContextThreshold: 5,
  minCharacterCoverage: 200, // Must cover at least 200 characters for groups of 1-8 lines
  singleCharThreshold: 500, // Single chars and punctuation runs need 500 characters
};

/**
 * Normalize a block of text: trim, lowercase, collapse whitespace.
 */
function normalizeBlock(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Simple string hash function (not cryptographic, just for comparison).
 * Uses a basic polynomial rolling hash.
 */
function hashBlock(normalized: string): string {
  let hash = 0;
  for (let i = 0; i < normalized.length; i++) {
    const char = normalized.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash; // Convert to 32-bit integer
  }
  return hash.toString(36);
}

/**
 * Check if a position is inside fenced code or a table.
 * This is a simplified check - looks for ``` or | patterns nearby.
 */
function isInSpecialContext(text: string, position: number, windowSize: number): boolean {
  const start = Math.max(0, position - windowSize);
  const end = Math.min(text.length, position + windowSize);
  const context = text.slice(start, end);

  // Check for fenced code blocks
  if (context.includes('```')) return true;

  // Check for tables (lines with pipes)
  const lines = context.split('\n');
  for (const line of lines) {
    if (line.includes('|') && line.split('|').length > 2) {
      return true;
    }
  }

  return false;
}

/**
 * Split text into blocks (lines and paragraphs).
 */
function splitIntoBlocks(
  text: string,
): Array<{ text: string; startIndex: number; endIndex: number }> {
  const blocks: Array<{ text: string; startIndex: number; endIndex: number }> = [];
  let currentIndex = 0;

  // Split by double newlines (paragraphs) or single newlines (lines)
  const lines = text.split('\n');
  for (const line of lines) {
    if (line.trim().length > 0) {
      blocks.push({
        text: line,
        startIndex: currentIndex,
        endIndex: currentIndex + line.length,
      });
    }
    currentIndex += line.length + 1; // +1 for the newline
  }

  return blocks;
}

/**
 * Detect repeated cycles of blocks (A-B-A-B patterns).
 */
function detectCycle(
  blocks: BlockEntry[],
  config: BlockRepeatConfig,
): {
  ok: false;
  kind: 'block-repeat';
  evidence: string;
  blockCount: number;
  startIndex: number;
} | null {
  if (blocks.length < config.minCycleLength * 2) {
    return null;
  }

  // Try different cycle lengths
  for (
    let cycleLength = config.minCycleLength;
    cycleLength <= config.maxCycleLength;
    cycleLength++
  ) {
    if (blocks.length < cycleLength * 2) break;

    // Check if the first cycleLength blocks repeat
    const firstCycle = blocks.slice(0, cycleLength);
    let cycleCount = 1;
    let currentIndex = cycleLength;

    while (currentIndex + cycleLength <= blocks.length) {
      const nextCycle = blocks.slice(currentIndex, currentIndex + cycleLength);

      // Check if this cycle matches the first
      let matches = true;
      for (let i = 0; i < cycleLength; i++) {
        const firstBlock = firstCycle[i];
        const nextBlock = nextCycle[i];
        if (!firstBlock || !nextBlock || firstBlock.hash !== nextBlock.hash) {
          matches = false;
          break;
        }
      }

      if (matches) {
        cycleCount++;
        currentIndex += cycleLength;
      } else {
        break;
      }
    }

    if (cycleCount >= 2) {
      // Found a repeating cycle
      const evidence = firstCycle.map((b) => b.normalized).join(' | ');
      return {
        ok: false,
        kind: 'block-repeat',
        evidence,
        blockCount: cycleCount * cycleLength,
        startIndex: blocks[0]?.startIndex ?? 0,
      };
    }
  }

  return null;
}

/**
 * Detect the block repeat detector on text.
 *
 * @param text - The text to analyze
 * @param config - Configuration for the detector
 * @returns 'ok' if no block repeat detected, or verdict with kind, evidence, and startIndex
 */
export function detectBlockRepeat(
  text: string,
  config: BlockRepeatConfig = DEFAULT_BLOCK_REPEAT_CONFIG,
): BlockRepeatVerdict {
  // Only check recent window
  const recentText = text.slice(-config.windowSize);
  const startIndex = text.length - recentText.length;

  const blocks = splitIntoBlocks(recentText);
  if (blocks.length < config.minOccurrences) {
    return { ok: true };
  }

  // Normalize and hash each block
  const blockEntries: BlockEntry[] = blocks.map((block) => {
    const normalized = normalizeBlock(block.text);
    const hash = hashBlock(normalized);
    const absoluteIndex = startIndex + block.startIndex;
    const inSpecial = isInSpecialContext(text, absoluteIndex, config.windowSize);

    return {
      hash,
      normalized,
      startIndex: absoluteIndex,
      endIndex: absoluteIndex + block.text.length,
      inSpecialContext: inSpecial,
    };
  });

  // Count occurrences of each hash and track positions
  const hashCounts = new Map<string, number>();
  const hashPositions = new Map<string, number[]>();

  for (let i = 0; i < blockEntries.length; i++) {
    const block = blockEntries[i];
    if (!block) continue;

    const count = hashCounts.get(block.hash) ?? 0;
    hashCounts.set(block.hash, count + 1);

    const positions = hashPositions.get(block.hash) ?? [];
    positions.push(i);
    hashPositions.set(block.hash, positions);
  }

  // Check for repeated blocks (use higher threshold for special contexts)
  // Must be back-to-back AND reach the latest character
  for (const [hash, count] of hashCounts) {
    const block = blockEntries.find((b) => b.hash === hash);
    const positions = hashPositions.get(hash) ?? [];

    if (!block || positions.length === 0) continue;

    const threshold = block.inSpecialContext
      ? config.specialContextThreshold
      : config.minOccurrences;

    if (count >= threshold) {
      // Check if the repetitions are back-to-back (consecutive positions)
      let isBackToBack = true;
      for (let i = 1; i < positions.length; i++) {
        const prevPos = positions[i - 1];
        const currPos = positions[i];
        if (prevPos === undefined || currPos === undefined || currPos !== prevPos + 1) {
          isBackToBack = false;
          break;
        }
      }

      if (!isBackToBack) continue;

      // Check if the last repetition reaches the end of the text
      const lastPosition = positions[positions.length - 1];
      if (lastPosition === undefined) continue;

      const lastBlock = blockEntries[lastPosition];
      if (!lastBlock || lastBlock.endIndex !== text.length) continue;

      // Check character coverage requirement
      const firstPosition = positions[0];
      if (firstPosition === undefined) continue;

      const firstBlock = blockEntries[firstPosition];
      if (!firstBlock) continue;

      const coveredChars = lastBlock.endIndex - firstBlock.startIndex;

      // For single characters and punctuation runs, use the higher threshold
      const isTinyUnit = block.normalized.length === 1 || /^[^\w\s]$/.test(block.normalized);
      const minCharsRequired = isTinyUnit
        ? config.singleCharThreshold
        : config.minCharacterCoverage;

      if (coveredChars >= minCharsRequired) {
        return {
          ok: false,
          kind: 'block-repeat',
          evidence: block.normalized,
          blockCount: count,
          startIndex: firstBlock.startIndex,
        };
      }
    }
  }

  // Check for repeating cycles
  const cycleResult = detectCycle(blockEntries, config);
  if (cycleResult !== null) {
    return cycleResult;
  }

  return { ok: true };
}

/**
 * Check if text contains a block repeat pattern.
 * This is a convenience function that returns just the boolean result.
 *
 * @param text - The text to check
 * @param config - Configuration for the detector
 * @returns true if block repeat detected, false otherwise
 */
export function hasBlockRepeat(
  text: string,
  config: BlockRepeatConfig = DEFAULT_BLOCK_REPEAT_CONFIG,
): boolean {
  const result = detectBlockRepeat(text, config);
  return !result.ok;
}
