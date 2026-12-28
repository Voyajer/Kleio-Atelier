/**
 * Suffix repeat detector for Kleio's loop detection system.
 *
 * ONE check replaces the old short-repeat and block-repeat detectors, and it
 * runs on both the text and the reasoning stream. Over the last 16000
 * characters, for every period p from 1 to 4000, count backwards from the end
 * while text[i] === text[i - p]: that count plus p is the REPEATED LENGTH (the
 * trailing run that is one unit of p, repeated). It is a loop when the
 * repeated length is at least 4 * p AND at least 200 characters — 500 when the
 * repeated unit has no letters or digits (a separator run like "-----").
 *
 * The verdict carries the START position of the repeat so the trim can keep
 * exactly one copy of the unit. Checked every 200 new characters by the
 * integration's gate (see loop-detection-integration.ts).
 */

/** Result of running the suffix repeat detector on text. */
export type SuffixRepeatVerdict =
  { ok: true } | { ok: false; kind: 'suffix-repeat'; evidence: string; startIndex: number };

/** Configuration for the suffix repeat detector. */
export interface SuffixRepeatConfig {
  /** The window of characters examined at the end of the text (default 16000). */
  windowSize: number;
  /** The largest period considered, 1..maxPeriod (default 4000). */
  maxPeriod: number;
  /** The unit must repeat at least this many times: length >= repeatFactor * period. */
  repeatFactor: number;
  /** Minimum repeated length with letters/digits in the unit (default 200). */
  minRepeatLength: number;
  /** Minimum repeated length when the unit has no letters or digits (default 500). */
  minRepeatLengthNoAlnum: number;
}

/** The defaults: the loop rule exactly as the spec states it. */
export const DEFAULT_SUFFIX_REPEAT_CONFIG: SuffixRepeatConfig = {
  windowSize: 16_000,
  maxPeriod: 4000,
  repeatFactor: 4,
  minRepeatLength: 200,
  minRepeatLengthNoAlnum: 500,
};

/** True when the string contains at least one letter or digit. */
function hasAlnum(text: string): boolean {
  return /[0-9A-Za-z]/.test(text);
}

/**
 * Detect a repeating suffix: a unit of p characters repeated back to back at
 * the END of the text, often enough to be a loop.
 *
 * The rule: for each period p, the repeated length (the backwards match count
 * plus p) must be >= repeatFactor * p AND >= the minimum length for the unit's
 * kind (500 when the unit holds no letters or digits, 200 otherwise).
 *
 * The smallest qualifying period wins: it is the real unit, and its start
 * position is where the trim must keep one copy from.
 *
 * @param text - The text to analyze (text or reasoning stream)
 * @param config - Configuration for the detector
 * @returns ok when nothing qualifies, or a verdict with the unit as evidence
 *   and the absolute start position of the first kept copy
 */
export function detectSuffixRepeat(
  text: string,
  config: SuffixRepeatConfig = DEFAULT_SUFFIX_REPEAT_CONFIG,
): SuffixRepeatVerdict {
  // The window is the last `windowSize` characters; positions below are
  // converted back to absolute indices on a verdict.
  const windowStart = Math.max(0, text.length - config.windowSize);
  const window = text.slice(windowStart);
  const length = window.length;

  // A repeat needs at least two copies of the unit inside the window.
  const maxPeriod = Math.min(config.maxPeriod, Math.floor(length / 2));

  for (let period = 1; period <= maxPeriod; period += 1) {
    // Count backwards from the end while window[i] === window[i - period].
    let i = length - 1;
    let matches = 0;
    while (i >= period && window[i] === window[i - period]) {
      matches += 1;
      i -= 1;
    }

    // The repeated length: the matches plus one unit.
    const repeatedLength = matches + period;

    // The unit is the first `period` characters of the repeat.
    const unitStart = length - repeatedLength;
    const unit = window.slice(unitStart, unitStart + period);
    const minLength = hasAlnum(unit) ? config.minRepeatLength : config.minRepeatLengthNoAlnum;

    if (repeatedLength >= config.repeatFactor * period && repeatedLength >= minLength) {
      return {
        ok: false,
        kind: 'suffix-repeat',
        evidence: unit,
        // Absolute start position: trimming keeps one copy from here.
        startIndex: windowStart + unitStart,
      };
    }
  }

  return { ok: true };
}

/**
 * Check whether a text ends in a repeating suffix.
 *
 * @param text - The text to check
 * @param config - Configuration for the detector
 * @returns true when the suffix rule fires
 */
export function hasSuffixRepeat(
  text: string,
  config: SuffixRepeatConfig = DEFAULT_SUFFIX_REPEAT_CONFIG,
): boolean {
  return !detectSuffixRepeat(text, config).ok;
}
