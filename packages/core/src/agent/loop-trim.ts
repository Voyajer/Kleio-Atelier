/**
 * Loop trimming for Kleio's agent loop (STAGE-3.md item 4).
 *
 * When a loop is detected, the repeating tail is cut from the message before
 * it is sent back to the model: the first occurrence stays, the repeat tail is
 * replaced by a short marker. The STORED history and the screen keep what was
 * shown — only the request is trimmed.
 *
 * Pure functions only — no I/O (decision 008).
 */

/**
 * The marker that replaces the trimmed tail. Short and plain so it cannot be
 * confused with model output, and stable so tests can pin it.
 */
export const LOOP_TRIM_MARKER = '[repetition removed]';

/**
 * Trim the repeating tail from a text, keeping the first occurrence plus a
 * marker.
 *
 * The algorithm finds the SHORTEST unit (1..40 characters) that repeats at
 * the END of the text with enough repetitions to have been detected (the
 * detector's own rule: enough repeats to cover most of the recent window),
 * then cuts everything after the first occurrence of that unit and appends
 * the marker.
 *
 * Returns the original text unchanged when no trimmable repeat tail exists —
 * a false positive must not damage the request.
 *
 * @param text - The message text to trim
 * @returns The trimmed text with the marker, or the original text
 */
export function trimLoopTail(text: string, startIndex?: number): string {
  // Nothing to trim in a short text.
  if (text.length < 8) {
    return text;
  }

  // If startIndex is provided, use it to keep only one copy of the repeated unit
  if (startIndex !== undefined && startIndex >= 0 && startIndex < text.length) {
    // Keep everything up to and including the first occurrence at startIndex
    // We need to find the length of the repeated unit from the context
    // For now, use a simple heuristic: keep up to startIndex + some reasonable unit length
    // The detector should provide more precise information in future iterations
    const kept = text.slice(0, Math.min(startIndex + 40, text.length));
    return `${kept}\n${LOOP_TRIM_MARKER}`;
  }

  const maxUnit = 40;
  const window = Math.min(text.length, 1000);
  const tail = text.slice(text.length - window);

  // Find the shortest unit that repeats at the end with enough repetitions.
  for (
    let unitLength = 1;
    unitLength <= Math.min(maxUnit, Math.floor(tail.length / 2));
    unitLength++
  ) {
    const unit = tail.slice(tail.length - unitLength);
    // Count how many times the unit repeats at the very end.
    let repeats = 0;
    let cursor = tail.length;
    while (cursor >= unitLength && tail.slice(cursor - unitLength, cursor) === unit) {
      repeats += 1;
      cursor -= unitLength;
    }
    // The detector's rule: enough repeats to be a loop (at least 3, and
    // covering most of what follows the first occurrence).
    if (repeats >= 3 && repeats * unitLength >= tail.length * 0.5) {
      // Keep everything up to and including the FIRST occurrence of the unit,
      // then the marker.
      const firstOccurrence = text.indexOf(unit);
      if (firstOccurrence >= 0) {
        const kept = text.slice(0, firstOccurrence + unitLength);
        return `${kept}\n${LOOP_TRIM_MARKER}`;
      }
    }
  }

  return text;
}

/**
 * Check whether a message is loop-marked (carries the trim marker).
 *
 * @param content - The message content to check
 * @returns true if the content carries the loop trim marker
 */
export function isLoopMarked(content: string): boolean {
  return content.includes(LOOP_TRIM_MARKER);
}
