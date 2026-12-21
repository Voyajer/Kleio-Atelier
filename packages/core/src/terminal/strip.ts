/**
 * The ANSI/prompt stripper for the MODEL's view of terminal output
 * (stage 2c item 1, DESIGN.md addendum: "Strip ANSI codes and prompt text
 * from what the model sees. Keep colors in the tab.").
 *
 * The tab keeps the RAW bytes (the `terminal-output` event stream). The model
 * gets the CLEANED text the terminal tool returns: no escape sequences, no
 * OSC 133 markers, and — because the interactive bash prompt is echoed back
 * by the pty on every command — no prompt text either. A model that saw
 * `bash-5.3$ echo hi` would think the prompt was part of the command's
 * output.
 *
 * What is stripped, and why each is here:
 *
 * - CSI sequences (`ESC [ … final`): colours, cursor movement, erase.
 * - OSC sequences (`ESC ] … BEL` or `ESC ] … ST`): titles, and the OSC 133
 *   markers the rcfile installs.
 * - Two-character escapes (`ESC` + one char): the common bare ones.
 * - Carriage returns and other control characters the pty echoes (CR, BEL,
 *   backspace sequences are collapsed; the rest of C0 is dropped except the
 *   ones that carry structure: \n stays, \t stays).
 * - The prompt text itself: everything up to and including the last prompt
 *   marker on a line. The rcfile's PS1 is a known, fixed string (see
 *   rcfile.ts: `KLEIO-PROMPT-START` … `KLEIO-PROMPT-END`), so the stripper
 *   removes the prompt by its MARKERS rather than by guessing at a shape —
 *   a prompt the user's own rcfile changes still gets removed, because the
 *   markers are the rcfile's, not the user's.
 *
 * The stripper is PURE and stateless per call: the tool passes the raw chunk
 * and gets the cleaned text. It never accumulates across calls, because the
 * manager already keeps the raw bytes in the ring buffer and can re-derive
 * the model's view from any cursor.
 */

/**
 * This module's entire job is matching the control characters a pty emits
 * (ESC, BEL, C0). The control-character escapes below are deliberate and
 * pinned by strip.test.ts, so the rule is suppressed per pattern.
 */
/** CSI: ESC [ parameter bytes … final byte (0x40–0x7E). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the ESC byte is the CSI opener.
const CSI_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]/g;
/** OSC: ESC ] … terminated by BEL or ST. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: ESC/BEL are the OSC delimiters.
const OSC_PATTERN = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
/** Bare two-character escapes (ESC + one printable char). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the ESC byte opens a two-char escape.
const TWO_CHAR_PATTERN = /\x1b[@-Z\\-_]/g;
/**
 * Control characters the pty may echo. \n and \t are kept (structure);
 * \r, \x07 (BEL), \x08 (backspace) and the rest of C0 are dropped. The
 * prompt markers are ASCII, so they survive this pass and are removed by
 * the prompt pass below.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: this pattern IS the C0 control range.
const CONTROL_PATTERN = /[\x00-\x08\x0b-\x1f\x7f]/g;
/**
 * The prompt markers the rcfile prints in PS1 (see rcfile.ts). Everything
 * between START and END is the prompt; the markers themselves go too, and so
 * does the prompt character the rcfile appends (`$ ` or `# `). The trailing
 * prompt char + its space are matched ATOMICALLY (`(?:[#\$] )?`): a command
 * that starts with `$` (e.g. `$FOO`) has no space after the `$`, so it is
 * never eaten. The pattern never spans a newline — a prompt is one line, and
 * a stray START without its END must NOT swallow the command lines that
 * follow (a chunk that starts mid-prompt has no START at all; the fragment
 * pass removes the stray marker).
 */
const PROMPT_PATTERN = /KLEIO-PROMPT-START[^\n]*?KLEIO-PROMPT-END(?:[#$] )?/g;
/** A stray marker with no partner (a truncated prompt) is still removed. */
const PROMPT_FRAGMENT_PATTERN = /KLEIO-PROMPT-(?:START|END)/g;

/**
 * Clean one raw chunk for the model's view: strip escape sequences and the
 * rcfile's prompt markers, keep the printable text and the line structure.
 */
export function stripForModel(raw: string): string {
  let text = raw;
  text = text.replace(CSI_PATTERN, '');
  text = text.replace(OSC_PATTERN, '');
  text = text.replace(TWO_CHAR_PATTERN, '');
  text = text.replace(PROMPT_PATTERN, '');
  text = text.replace(PROMPT_FRAGMENT_PATTERN, '');
  text = text.replace(CONTROL_PATTERN, '');
  return text;
}
