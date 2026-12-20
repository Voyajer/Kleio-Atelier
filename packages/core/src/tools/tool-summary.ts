import type { ToolCall } from './tools.js';

/**
 * The short summary of a tool call's key input (stage 2b item 5: the collapsed
 * line shows "tool name, short summary, status").
 *
 * The summary is a one-line digest for the collapsed display ONLY. It never
 * replaces the full arguments (those ride the events for the expanded detail,
 * rendered as plain text) and it never parses the arguments as anything but
 * text: a malformed call still gets a summary, built from the raw text.
 */

/** Longest the whole digest keeps, in characters. */
const SUMMARY_MAX_CHARS = 120;

/**
 * Build the collapsed-line summary of one call's arguments text.
 *
 * - Malformed arguments (decision 010) get `malformed: <raw, clipped>` — the
 *   digest says the input is broken without pretending to understand it.
 * - Parsed JSON objects become `key=value` pairs joined by spaces (a no-arg
 *   call `{}` gets an empty summary — the tool name already carries the line).
 * - A JSON scalar or any non-object text becomes that text, clipped.
 */
export function toolCallSummary(call: ToolCall): string {
  if (call.malformedArguments === true) {
    return `malformed: ${clip(call.arguments)}`;
  }
  if (call.arguments.length === 0) return '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(call.arguments);
  } catch {
    return clip(call.arguments);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return clip(String(parsed));
  }
  const pairs: string[] = [];
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    pairs.push(`${key}=${formatValue(value)}`);
  }
  return clip(pairs.join(' '));
}

/** One value in the digest: strings quoted so empty stays visible, else JSON. */
function formatValue(value: unknown): string {
  if (typeof value === 'string') return `"${clip(value)}"`;
  if (value === undefined) return 'undefined';
  return clip(JSON.stringify(value) ?? String(value));
}

/** Clip text to the digest budget, marking that it was cut. */
function clip(text: string): string {
  if (text.length <= SUMMARY_MAX_CHARS) return text;
  return `${text.slice(0, SUMMARY_MAX_CHARS)}…`;
}
