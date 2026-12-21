/**
 * The sudo password-prompt detector (stage 2c item 3 — completed from the
 * item-1 seam stub).
 *
 * DESIGN.md addendum: "Sudo is allowed but always asks. When a password
 * prompt is detected: block agent input to that terminal, tell the agent
 * 'waiting for the user to enter the password', pause approval and idle
 * timers, and let the user type it in the tab. The password never appears in
 * model-visible output, events or logs."
 *
 * Item 3 owns the full behaviour. This module owns the DETECTION half of it:
 *
 * - `detectSudoPrompt(chunk)` inspects a raw chunk for a sudo-style password
 *   prompt. It recognises the two shapes a real sudo prints and nothing else —
 *   `[sudo] password` and `password for` — and returns whether a prompt was
 *   seen. It NEVER returns the chunk's content: a password typed after the
 *   prompt must not flow through this function or any log of it (the no-leak
 *   property is item 3's sentinel test, but the seam is built so it holds —
 *   the detector sees the prompt, not the answer).
 * - The manager calls `noteSudoPrompt` on every chunk; when it returns true
 *   the manager locks the terminal's input, sets `sudoPromptPending`, and
 *   (through the tool) pauses the pending approval's timer (decision 014).
 *   The manager clears both when the command's END marker arrives — the
 *   documented release rule (decision 014): the prompt is over when the
 *   command is over.
 *
 * Deliberately narrow: a false positive (a command whose OUTPUT contains
 * "password for") would block agent input unnecessarily, and a false negative
 * lets the agent type into a password prompt. The two shapes below are the
 * ones sudo itself prints; they are the documented detection surface and are
 * pinned by sudo.test.ts.
 *
 * Detection runs on the RAW stream bytes the manager sees, before any
 * stripping: a prompt can carry ANSI colour codes around the words, and the
 * patterns match the words regardless.
 */

/** The prompt shapes sudo prints, as they appear in the raw stream. */
const SUDO_PROMPT_PATTERNS: readonly RegExp[] = [/\[sudo\]\s+password/i, /password\s+for\s/i];

/** True when a raw chunk contains a sudo-style password prompt. */
export function detectSudoPrompt(chunk: string): boolean {
  return SUDO_PROMPT_PATTERNS.some((pattern) => pattern.test(chunk));
}

/**
 * The manager seam: called on every raw chunk. It returns true when a prompt
 * was detected; the manager then locks the terminal's input and sets
 * `sudoPromptPending` (and the tool pauses the pending approval's timer).
 * The chunk itself is never stored here — the detector sees the prompt, not
 * the answer (the no-leak seam, decision 014).
 */
export function noteSudoPrompt(chunk: string): boolean {
  return detectSudoPrompt(chunk);
}
