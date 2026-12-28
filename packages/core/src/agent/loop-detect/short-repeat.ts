/**
 * Short repeat detector for Kleio's loop detection system (STAGE-3.md item 1).
 *
 * Detects units of 1 to 40 characters repeated back to back, with repeat count
 * scaled by unit length (about 20 for tiny units, fewer for longer ones) and
 * covering most of the recent window. Checked on every delta chunk and cheap.
 */

/** Result of running the short repeat detector on text. */
export type ShortRepeatVerdict =
  { ok: true } | { ok: false; kind: 'short-repeat'; evidence: string; startIndex: number };

/** Configuration for the short repeat detector. */
export interface ShortRepeatConfig {
  /** Minimum unit length to consider (1-40 characters). */
  minUnitLength: number;
  /** Maximum unit length to consider (1-40 characters). */
  maxUnitLength: number;
  /** Base repeat count for tiny units (around 20). */
  baseRepeatCount: number;
  /** How much of the recent window must be covered (0-1). */
  windowCoverage: number;
  /** Maximum recent window size in characters. */
  maxWindowSize: number;
  /** Must repeat at least this many times in a row. */
  minRepeatCount: number;
  /** Must cover at least this many characters (for multi-char units). */
  minCharacterCoverage: number;
  /** Single characters and punctuation runs need this many characters. */
  singleCharThreshold: number;
}

/** Default configuration with sensible defaults from STAGE-3.md. */
export const DEFAULT_SHORT_REPEAT_CONFIG: ShortRepeatConfig = {
  minUnitLength: 1,
  maxUnitLength: 40,
  baseRepeatCount: 20,
  windowCoverage: 0.7, // 70% of recent window
  maxWindowSize: 1000, // Check last 1000 characters
  minRepeatCount: 4, // Must repeat at least 4 times in a row
  minCharacterCoverage: 200, // Must cover at least 200 characters (500 for single char/punctuation)
  singleCharThreshold: 500, // Single chars and punctuation runs need 500 characters
};

/**
 * Detect if a unit of characters is repeated back to back.
 *
 * @param text - The text to analyze
 * @param config - Configuration for the detector
 * @returns 'ok' if no short repeat detected, or verdict with kind, evidence, and startIndex
 */
export function detectShortRepeat(
  text: string,
  config: ShortRepeatConfig = DEFAULT_SHORT_REPEAT_CONFIG,
): ShortRepeatVerdict {
  if (text.length < config.minUnitLength * 2) {
    return { ok: true };
  }

  // Only check recent window
  const recentText = text.slice(-config.maxWindowSize);
  const startIndex = text.length - recentText.length;

  // Try different unit lengths from min to max
  for (let unitLength = config.minUnitLength; unitLength <= config.maxUnitLength; unitLength++) {
    if (unitLength > recentText.length / 2) break; // Not enough text to repeat

    // Scale repeat count by unit length (fewer repeats for longer units)
    // For tiny units (1-5 chars), require ~20 repeats
    // For longer units, require fewer
    const requiredRepeats = Math.max(
      Math.floor(config.baseRepeatCount * (5 / unitLength)),
      config.minRepeatCount, // Use new minimum repeat count
    );

    // Check if this unit is repeated at least requiredRepeats times
    const unit = recentText.slice(0, unitLength);
    let repeatCount = 0;
    let currentIndex = 0;

    while (currentIndex < recentText.length) {
      const potentialUnit = recentText.slice(currentIndex, currentIndex + unitLength);

      if (potentialUnit === unit) {
        repeatCount++;
        currentIndex += unitLength;
      } else {
        break;
      }
    }

    // Check if we have enough repeats and they cover most of the window
    if (repeatCount >= requiredRepeats) {
      const coveredChars = repeatCount * unitLength;

      // For single characters and punctuation runs, use the higher threshold
      const isTinyUnit = unitLength === 1 || /^[^\w\s]$/.test(unit);
      const minCharsRequired = isTinyUnit
        ? config.singleCharThreshold
        : config.minCharacterCoverage;

      // Check if we meet the minimum character coverage requirement
      if (coveredChars >= minCharsRequired) {
        // The repetition must be back-to-back AND reach the latest character
        // This means the repeated sequence must extend to the end of the text
        const lastRepeatEnd = startIndex + repeatCount * unitLength;
        if (lastRepeatEnd === text.length) {
          const coverageRatio = coveredChars / recentText.length;

          if (coverageRatio >= config.windowCoverage) {
            return {
              ok: false,
              kind: 'short-repeat',
              evidence: unit,
              startIndex: startIndex, // Absolute position in original text
            };
          }
        }
      }
    }
  }

  return { ok: true };
}

/**
 * Check if text contains a short repeat pattern.
 * This is a convenience function that returns just the boolean result.
 *
 * @param text - The text to check
 * @param config - Configuration for the detector
 * @returns true if short repeat detected, false otherwise
 */
export function hasShortRepeat(
  text: string,
  config: ShortRepeatConfig = DEFAULT_SHORT_REPEAT_CONFIG,
): boolean {
  const result = detectShortRepeat(text, config);
  return !result.ok;
}
