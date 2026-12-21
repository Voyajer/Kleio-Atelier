/**
 * The PTY host boundary (stage 2c item 1, decision 011).
 *
 * STAGE-2.md says "Terminal manager in core (node-pty)", but `@kleio/core`
 * compiles with no Node lib and no `@types/node` by design (decision 008) and
 * must never import Electron (DESIGN.md §3). So the manager's LOGIC lives
 * here, behind this small injected interface — the same dependency-injection
 * shape as `ApprovalsOptions.scheduleTimer` (approvals.ts:130-178): the core
 * cannot name `setTimeout`, so the host supplies it; the core cannot name
 * `node-pty`, so the host supplies that too.
 *
 * The REAL node-pty binding is loaded in `apps/desktop/src/core-host/` (plain
 * Node, Electron's ABI — rebuilt for it by `pnpm run rebuild:native`) and
 * implements this interface. Core unit tests inject a FAKE host that emits
 * scripted bytes; that fake is also what the sudo tests use later (item 3).
 *
 * The interface is deliberately tiny: spawn, write, resize, interrupt, kill,
 * an onData subscription and an exit notification. Nothing else may leak
 * through this boundary (decision 011: "Do NOT widen core's access beyond the
 * injected interface").
 */

/** Opaque handle for a spawned PTY. The host's own object; core never inspects it. */
export type PtyHandle = unknown;

/** Opaque handle for an onData subscription, so the manager can dispose it. */
export type PtySubscription = unknown;

/** One PTY the manager can drive. All methods are synchronous by contract. */
export interface PtyHost {
  /**
   * Spawn a process attached to a pseudoterminal.
   *
   * `env` is the COMPLETE environment for the child (the host may add its own
   * keys, e.g. TERM, but the manager decides what Kleio sets). `cwd` is the
   * working folder for the terminal. The returned handle is the pty itself.
   */
  spawn(options: {
    file: string;
    args: string[];
    cols: number;
    rows: number;
    cwd: string;
    env: Record<string, string>;
  }): PtyHandle;
  /** Write text to the pty (what the user typed, or a command to run). */
  write(handle: PtyHandle, data: string): void;
  /** Resize the pty's window. */
  resize(handle: PtyHandle, cols: number, rows: number): void;
  /**
   * Interrupt the foreground job (Ctrl-C). This is the emergency-stop path
   * for a terminal: it must never kill the shell itself (DESIGN.md addendum:
   * "send Ctrl-C to foreground jobs, leave shells open").
   */
  interrupt(handle: PtyHandle): void;
  /** Kill the pty (close the terminal). */
  kill(handle: PtyHandle): void;
  /**
   * Subscribe to the pty's output. The callback receives raw data chunks
   * exactly as the pty produced them (strings, utf8-decoded by the host).
   * Returns a subscription handle for `dispose`.
   */
  onData(handle: PtyHandle, callback: (data: string) => void): PtySubscription;
  /**
   * Subscribe to the pty's exit. The callback receives the exit code when the
   * child process ends. Returns a subscription handle for `dispose`.
   */
  onExit(handle: PtyHandle, callback: (exitCode: number) => void): PtySubscription;
  /** Dispose a subscription previously returned by onData/onExit. */
  dispose(subscription: PtySubscription): void;
}
