/**
 * The sudo password-prompt detector (stage 2c item 3 — STUB in item 1).
 *
 * DESIGN.md addendum: "Sudo is allowed but always asks. When a password
 * prompt is detected: block agent input to that terminal, tell the agent
 * 'waiting for the user to enter the password', pause approval and idle
 * timers, and let the user type it in the tab. The password never appears in
 * model-visible output, events or logs."
 *
 * Item 3 owns the full behaviour (the sentinel test, the timer pause, the
 * agent-input block). This item 1 stub provides the SEAM the manager already
 * calls, so item 3 completes it without touching the manager:
 *
 * - `detectSudoPrompt(chunk)` inspects the model's view of a raw chunk for a
 *   sudo-style password prompt. The stub recognises the two shapes a real sudo
 *   prints and nothing else — `[sudo] password` and `password for` — and
 *   returns whether a prompt was seen. It NEVER returns the chunk's content:
 *   a password typed after the prompt must not flow through this function or
 *   any log of it (the no-leak property is item 3's sentinel test, but the
 *   seam is built so it holds — the detector sees the prompt, not the answer).
 * - The manager records the flag per terminal (`sudoPromptPending`) so item 3
 *   can act on it; item 1 only sets and clears it.
 *
 * Deliberately narrow: a false positive (a command whose OUTPUT contains
 * "password for") would block agent input unnecessarily, and a false negative
 * lets the agent type into a password prompt. The two shapes below are the
 * ones sudo itself prints; item 3 may widen them behind the same seam.
 */

/** The prompt shapes sudo prints, as they appear in the model's view. */
const SUDO_PROMPT_PATTERNS: readonly RegExp[] = [/\[sudo\]\s+password/i, /password\s+for\s/i];

/** True when a raw chunk contains a sudo-style password prompt. */
export function detectSudoPrompt(chunk: string): boolean {
  return SUDO_PROMPT_PATTERNS.some((pattern) => pattern.test(chunk));
}

/**
 * Item 3 seam: the manager calls this on every raw chunk. It returns true
 * when a prompt was detected; the manager sets the terminal's
 * `sudoPromptPending` flag and (item 3) blocks agent input, tells the agent,
 * and pauses the timers. The chunk itself is never stored here.
 */
export function noteSudoPrompt(chunk: string): boolean {
  return detectSudoPrompt(chunk);
}
