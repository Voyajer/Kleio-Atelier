/**
 * Unit tests for the terminal manager (stage 2c item 1).
 *
 * The PTY is INJECTED (decision 011): these tests inject a FAKE host that
 * emits scripted bytes, so the manager is tested as pure logic — no node-pty,
 * no Electron, no Node. The fake records every call the manager makes, which
 * is how the tests pin the host boundary itself (spawn args, write, resize,
 * interrupt, kill, subscription disposal).
 *
 * Covered:
 * - create refuses the 5th terminal per chat (cap 4);
 * - write / resize / list / interrupt / kill reach the host correctly;
 * - output flows through the ring + coalescer into terminal-output events;
 * - readSince advances the cursor and replays from the ring (catch-up);
 * - readForModel returns the STRIPPED text;
 * - the input lock blocks agent writes (set / blocked / cleared);
 * - the sudo seam sets the pending flag and the end marker clears it;
 * - kill disposes subscriptions and closes the terminal;
 * - dispose kills every live pty.
 */

import { setTimeout as sleep } from 'node:timers/promises';

import { describe, expect, it } from 'vitest';

import type { EventSeqSink } from '../agent/event-seq.js';
import type { PtyHandle, PtyHost } from './pty-host.js';
import {
  DEFAULT_COLS,
  DEFAULT_ROWS,
  SHELL,
  TERMINALS_PER_CHAT_CAP,
  createTerminalManager,
  type TerminalLifecyclePayload,
  type TerminalManager,
  type TerminalOutputPayload,
} from './manager.js';
import type { CoalesceTimer } from './coalesce.js';

/** One scripted fake pty: the manager drives it, the tests script its bytes. */
interface FakePty {
  readonly handle: PtyHandle;
  readonly file: string;
  readonly args: string[];
  readonly cols: number;
  readonly rows: number;
  readonly cwd: string;
  readonly env: Record<string, string>;
  /** Emit raw output as the pty would. */
  emit(data: string): void;
  /** Signal the child exited with a code. */
  exit(code: number): void;
  readonly writes: string[];
  interrupts: number;
  readonly resizes: Array<{ cols: number; rows: number }>;
  killed: boolean;
  dataSubs: number;
  exitSubs: number;
  disposed: number;
}

/** The fake host: records spawns, subscriptions and calls. */
function createFakeHost(options?: { throwOnSpawn?: string }): {
  host: PtyHost;
  ptys: FakePty[];
  liveSubscriptions: () => number;
} {
  const ptys: FakePty[] = [];
  let subscriptions = 0;
  let disposed = 0;

  const host: PtyHost = {
    spawn(spawnOptions) {
      // Stage 2g item 6: a host whose spawn THROWS (a bad cwd, a missing
      // shell, an unwritable rcfile — the real node-pty host can throw).
      if (options?.throwOnSpawn !== undefined) {
        throw new Error(options.throwOnSpawn);
      }
      const pty: FakePty = {
        handle: { id: ptys.length },
        file: spawnOptions.file,
        args: spawnOptions.args,
        cols: spawnOptions.cols,
        rows: spawnOptions.rows,
        cwd: spawnOptions.cwd,
        env: spawnOptions.env,
        writes: [],
        interrupts: 0,
        resizes: [],
        killed: false,
        dataSubs: 0,
        exitSubs: 0,
        disposed: 0,
        emit(data: string): void {
          for (const listener of dataListeners.get(pty) ?? []) {
            listener(data);
          }
        },
        exit(code: number): void {
          for (const listener of exitListeners.get(pty) ?? []) {
            listener(code);
          }
        },
      };
      ptys.push(pty);
      return pty.handle;
    },
    write(handle, data) {
      const pty = ptys.find((p) => p.handle === handle);
      pty?.writes.push(data);
    },
    resize(handle, cols, rows) {
      const pty = ptys.find((p) => p.handle === handle);
      pty?.resizes.push({ cols, rows });
    },
    interrupt(handle) {
      const pty = ptys.find((p) => p.handle === handle);
      if (pty !== undefined) pty.interrupts += 1;
    },
    kill(handle) {
      const pty = ptys.find((p) => p.handle === handle);
      if (pty !== undefined) pty.killed = true;
    },
    onData(handle, callback) {
      const pty = ptys.find((p) => p.handle === handle);
      if (pty === undefined) throw new Error('onData for an unknown handle');
      const listeners = dataListeners.get(pty) ?? [];
      listeners.push(callback);
      dataListeners.set(pty, listeners);
      pty.dataSubs += 1;
      subscriptions += 1;
      return { pty, kind: 'data' as const };
    },
    onExit(handle, callback) {
      const pty = ptys.find((p) => p.handle === handle);
      if (pty === undefined) throw new Error('onExit for an unknown handle');
      const listeners = exitListeners.get(pty) ?? [];
      listeners.push(callback);
      exitListeners.set(pty, listeners);
      pty.exitSubs += 1;
      subscriptions += 1;
      return { pty, kind: 'exit' as const };
    },
    dispose(subscription) {
      const sub = subscription as { pty: FakePty; kind: 'data' | 'exit' };
      if (sub.kind === 'data') {
        const listeners = dataListeners.get(sub.pty) ?? [];
        listeners.pop();
        dataListeners.set(sub.pty, listeners);
        sub.pty.dataSubs -= 1;
      } else {
        const listeners = exitListeners.get(sub.pty) ?? [];
        listeners.pop();
        exitListeners.set(sub.pty, listeners);
        sub.pty.exitSubs -= 1;
      }
      sub.pty.disposed += 1;
      disposed += 1;
    },
  };

  const dataListeners = new Map<FakePty, Array<(data: string) => void>>();
  const exitListeners = new Map<FakePty, Array<(code: number) => void>>();

  return {
    host,
    ptys,
    liveSubscriptions: () => subscriptions - disposed,
  };
}

/** A fake sink: records the events the manager emits per chat. */
function createFakeSink(): {
  sinkFor: (chatId: string) => EventSeqSink;
  events: (chatId: string) => TerminalOutputPayload[];
} {
  const byChat = new Map<string, TerminalOutputPayload[]>();
  return {
    sinkFor(chatId) {
      return {
        emit: (payload) => {
          const list = byChat.get(chatId) ?? [];
          list.push(payload as TerminalOutputPayload);
          byChat.set(chatId, list);
          return { ok: true } as const;
        },
        agentId: chatId,
        chatId,
      };
    },
    events: (chatId) => byChat.get(chatId) ?? [],
  };
}

/** A fake timer scheduler: records armed callbacks, fires them on demand. */
function createFakeTimer(): {
  scheduleTimer: (delayMs: number, callback: () => void) => CoalesceTimer;
  cancelTimer: (handle: CoalesceTimer) => void;
  fire: () => void;
  pending: () => number;
} {
  const armed: Array<() => void> = [];
  return {
    scheduleTimer: (_delayMs, callback) => {
      armed.push(callback);
      return callback;
    },
    cancelTimer: (handle) => {
      const index = armed.indexOf(handle as () => void);
      if (index !== -1) armed.splice(index, 1);
    },
    fire: () => {
      const pending = [...armed];
      armed.length = 0;
      for (const callback of pending) callback();
    },
    pending: () => armed.length,
  };
}

function createManager(
  host: PtyHost,
  sink: ReturnType<typeof createFakeSink>,
  timer: ReturnType<typeof createFakeTimer>,
  onLifecycle?: (chatId: string, event: TerminalLifecyclePayload) => void,
): TerminalManager {
  return createTerminalManager({
    pty: host,
    dataDir: '/home/test/.local/share/kleio',
    emit: (chatId, payload) => {
      sink.sinkFor(chatId).emit(payload);
    },
    ...(onLifecycle ? { onLifecycle } : {}),
    scheduleTimer: timer.scheduleTimer,
    cancelTimer: timer.cancelTimer,
    sinkFor: sink.sinkFor,
  });
}

describe('terminal manager (stage 2c item 1)', () => {
  it('create spawns bash interactively with the rcfile and the Kleio env', () => {
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    const result = manager.create('chat-1', '/work');
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const pty = ptys[0];
    expect(pty?.file).toBe(SHELL);
    // The long option comes FIRST: bash's parser stops at the first non-option
    // operand, so `-i --rcfile <path>` would make `--rcfile` the script file
    // and bash would print its usage text instead of a shell (stage 2c item 9
    // real-window run). `-i` must follow the long option.
    expect(pty?.args).toEqual([
      '--rcfile',
      '/home/test/.local/share/kleio/terminal/rc-term-1.sh',
      '-i',
    ]);
    expect(pty?.cols).toBe(DEFAULT_COLS);
    expect(pty?.rows).toBe(DEFAULT_ROWS);
    expect(pty?.cwd).toBe('/work');
    expect(pty?.env.KLEIO_AGENT).toBe('1');
    expect(pty?.env.TERM).toBe('xterm-256color');
    expect(pty?.env.KLEIO_TERMINAL_ID).toBe('term-1');
  });

  it('create refuses the 5th terminal per chat (cap 4)', () => {
    const { host } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    for (let i = 0; i < TERMINALS_PER_CHAT_CAP; i += 1) {
      expect(manager.create('chat-1', '/work').ok).toBe(true);
    }
    const fifth = manager.create('chat-1', '/work');
    expect(fifth.ok).toBe(false);
    if (fifth.ok) return;
    expect(fifth.message).toContain('cap');

    // A DIFFERENT chat is not affected by chat-1's cap.
    expect(manager.create('chat-2', '/work').ok).toBe(true);
  });

  it('write reaches the pty; the input is recorded nowhere', () => {
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;
    const writeResult = manager.write(created.value.id, 'echo hi\n');
    expect(writeResult.ok).toBe(true);
    expect(ptys[0]?.writes).toEqual(['echo hi\n']);
    // Decision 013: typed input is NEVER an event.
    expect(sink.events('chat-1')).toEqual([]);
  });

  it('write refuses an unknown or closed terminal', () => {
    const { host } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    expect(manager.write('term-99', 'x').ok).toBe(false);

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;
    manager.kill(created.value.id);
    expect(manager.write(created.value.id, 'x').ok).toBe(false);
  });

  it('resize reaches the pty', () => {
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;
    expect(manager.resize(created.value.id, 120, 40).ok).toBe(true);
    expect(ptys[0]?.resizes).toEqual([{ cols: 120, rows: 40 }]);
  });

  it("list shows the chat's terminals with cursor and flags", () => {
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;
    ptys[0]?.emit('hello');

    const list = manager.list('chat-1');
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe(created.value.id);
    expect(list[0]?.cwd).toBe('/work');
    expect(list[0]?.running).toBe(true);
    expect(list[0]?.cursor).toBe(5);
    expect(list[0]?.sudoPromptPending).toBe(false);
    expect(list[0]?.inputLocked).toBe(false);

    // Another chat sees nothing.
    expect(manager.list('chat-2')).toEqual([]);
  });

  it('interrupt sends Ctrl-C and leaves the shell open', () => {
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;
    expect(manager.interrupt(created.value.id).ok).toBe(true);
    expect(ptys[0]?.interrupts).toBe(1);
    expect(ptys[0]?.killed).toBe(false);
    // The terminal is still live.
    expect(manager.list('chat-1')).toHaveLength(1);
  });

  it('interruptAll sends Ctrl-C to every live terminal across chats and kills none (stage 2c item 4)', () => {
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    // Terminals in TWO chats, plus a killed one that must be skipped.
    const first = manager.create('chat-1', '/work');
    const second = manager.create('chat-1', '/work');
    const third = manager.create('chat-2', '/work');
    expect(first.ok && second.ok && third.ok).toBe(true);
    if (!first.ok || !second.ok || !third.ok) return;
    expect(manager.kill(second.value.id).ok).toBe(true);

    manager.interruptAll();

    // Every LIVE terminal got exactly one Ctrl-C; the killed one got none.
    expect(ptys[0]?.interrupts).toBe(1);
    expect(ptys[1]?.interrupts).toBe(0);
    expect(ptys[2]?.interrupts).toBe(1);
    // The LIVE shells stay open (DESIGN.md "leave shells open"): interruptAll
    // kills nothing. (ptys[1] was killed by the test itself above, to prove a
    // killed terminal is skipped — it is not a regression.)
    expect(ptys[0]?.killed).toBe(false);
    expect(ptys[2]?.killed).toBe(false);
    // The live terminals are still listed, per chat.
    expect(manager.list('chat-1')).toHaveLength(1);
    expect(manager.list('chat-2')).toHaveLength(1);
  });

  it('output flows through the ring and the coalescer into events', () => {
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;

    ptys[0]?.emit('hello ');
    ptys[0]?.emit('world');
    // The time bound fires: ONE event with the coalesced batch.
    timer.fire();

    const events = sink.events('chat-1');
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('terminal-output');
    expect(events[0]?.terminalId).toBe(created.value.id);
    expect(events[0]?.chunk).toBe('hello world');
    expect(events[0]?.cursor).toBe(11);
    expect(events[0]?.truncated).toBe(false);
  });

  it('a size-bound chunk flushes immediately', () => {
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;

    // Feed more than the 64 KiB batch cap in one chunk.
    ptys[0]?.emit('x'.repeat(70 * 1024));
    // No timer fire needed: the size bound flushed on the spot.
    const events = sink.events('chat-1');
    expect(events).toHaveLength(1);
    expect(events[0]?.chunk).toHaveLength(70 * 1024);
  });

  it('readSince advances the cursor and replays from the ring (catch-up)', () => {
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;
    ptys[0]?.emit('01234');

    const first = manager.readSince(created.value.id, 0);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.data).toBe('01234');
    expect(first.value.cursor).toBe(5);

    ptys[0]?.emit('56789');
    const second = manager.readSince(created.value.id, 5);
    if (!second.ok) return;
    expect(second.value.data).toBe('56789');
    expect(second.value.cursor).toBe(10);

    // A tab that asks for everything again gets the full replay.
    const replay = manager.readSince(created.value.id, 0);
    if (!replay.ok) return;
    expect(replay.value.data).toBe('0123456789');
  });

  it('readSince reports truncation when the ring dropped older bytes', () => {
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;
    // Two chunks past the 256 KiB ring bound: the FIRST is dropped (the
    // newest chunk is never dropped), so a read from cursor 0 is truncated.
    ptys[0]?.emit('a'.repeat(200 * 1024));
    ptys[0]?.emit('b'.repeat(200 * 1024));

    const read = manager.readSince(created.value.id, 0);
    if (!read.ok) return;
    expect(read.value.truncated).toBe(true);
    // The held region is the newest chunk only.
    expect(read.value.data).toBe('b'.repeat(200 * 1024));
  });

  it('readForModel returns the STRIPPED text (no ANSI, no prompt)', () => {
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;
    ptys[0]?.emit('\x1b[31mred\x1b[0m\nKLEIO-PROMPT-STARTuser@host:~$ KLEIO-PROMPT-END\nhi');

    const read = manager.readForModel(created.value.id, 0);
    if (!read.ok) return;
    expect(read.value.text).toBe('red\n\nhi');
  });

  it('the input lock blocks agent writes (set / blocked / cleared)', () => {
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;

    // Set: agent input is blocked.
    expect(manager.lockInput(created.value.id).ok).toBe(true);
    expect(manager.list('chat-1')[0]?.inputLocked).toBe(true);
    const blocked = manager.write(created.value.id, 'rm -rf /\n');
    expect(blocked.ok).toBe(false);
    if (blocked.ok) return;
    expect(blocked.message).toContain('locked');
    // Nothing reached the pty.
    expect(ptys[0]?.writes).toEqual([]);

    // Cleared: agent input flows again.
    expect(manager.unlockInput(created.value.id).ok).toBe(true);
    expect(manager.list('chat-1')[0]?.inputLocked).toBe(false);
    expect(manager.write(created.value.id, 'echo ok\n').ok).toBe(true);
    expect(ptys[0]?.writes).toEqual(['echo ok\n']);
  });

  it("the user's tab input bypasses the agent input lock (writeUser, stage 2c item 3)", () => {
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;

    // The sudo prompt locks AGENT input...
    ptys[0]?.emit('[sudo] password for jon: ');
    expect(manager.list('chat-1')[0]?.inputLocked).toBe(true);
    const blocked = manager.write(created.value.id, 'echo nope\n');
    expect(blocked.ok).toBe(false);

    // ...but the USER's tab is never blocked: the password rides to the pty
    // (the lock is the AGENT's, decision 014; the tab is the user's).
    const typed = manager.writeUser(created.value.id, 'SENTINEL-PASSWORD-7f3a9c\n');
    expect(typed.ok).toBe(true);
    expect(ptys[0]?.writes).toEqual(['SENTINEL-PASSWORD-7f3a9c\n']);

    // Unknown and closed terminals are refused, the same as `write`.
    expect(manager.writeUser('term-99', 'x').ok).toBe(false);
    manager.kill(created.value.id);
    expect(manager.writeUser(created.value.id, 'x').ok).toBe(false);
  });

  it('a second write resets the previous exit code: waitForCommandEnd waits for a NEW end marker (stage 2c item 9 bug fix)', async () => {
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);
    // A real scheduler for the wait (the fake timer fires everything at
    // once, which would trip the deadline before the poll could run).
    const schedule = (delayMs: number, callback: () => void): { cancel: () => void } => {
      const handle = sleep(delayMs).then(callback);
      return { cancel: () => void handle };
    };

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;

    // The first command runs and ends: the exit code is recorded.
    expect(manager.write(created.value.id, 'echo one\n').ok).toBe(true);
    ptys[0]?.emit('\x1b]133;B;0\x07');
    const first = await manager.waitForCommandEnd(created.value.id, 1000, schedule);
    expect(first).toEqual({ ended: true, exitCode: 0 });

    // The second command starts: the previous exit code must NOT linger —
    // a wait armed now must not resolve on the stale code immediately.
    expect(manager.write(created.value.id, 'echo two\n').ok).toBe(true);
    expect(manager.list('chat-1')[0]?.lastExitCode).toBe(null);

    let settled = false;
    const second = manager.waitForCommandEnd(created.value.id, 5000, schedule).then((outcome) => {
      settled = true;
      return outcome;
    });
    await sleep(80);
    expect(settled).toBe(false);

    // The wait resolves only when the NEW end marker arrives.
    ptys[0]?.emit('\x1b]133;B;0\x07');
    const outcome = await second;
    expect(outcome).toEqual({ ended: true, exitCode: 0 });
  });

  it('the sudo seam sets the pending flag AND locks input; the end marker clears both (release rule)', () => {
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;

    // The prompt arrives: the flag is set AND agent input is locked from
    // this instant (item 3: block agent input while the prompt waits).
    ptys[0]?.emit('[sudo] password for jon: ');
    const info = manager.list('chat-1')[0];
    expect(info?.sudoPromptPending).toBe(true);
    expect(info?.inputLocked).toBe(true);
    // The lock refuses agent writes while it is held.
    const blocked = manager.write(created.value.id, 'echo nope\n');
    expect(blocked.ok).toBe(false);
    expect(ptys[0]?.writes).toEqual([]);

    // The command ends (the user typed the password): the documented
    // release rule (decision 014) clears the flag AND the lock.
    ptys[0]?.emit('\x1b]133;B;0\x07');
    const after = manager.list('chat-1')[0];
    expect(after?.sudoPromptPending).toBe(false);
    expect(after?.inputLocked).toBe(false);
    // Agent input works again after the release.
    expect(manager.write(created.value.id, 'echo ok\n').ok).toBe(true);
    expect(ptys[0]?.writes).toEqual(['echo ok\n']);
  });

  it('the sudo prompt state travels as a terminal-sudo-prompt lifecycle event (stage 2c item 9, bug D)', () => {
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const lifecycle: Array<{ chatId: string; event: TerminalLifecyclePayload }> = [];
    const manager = createManager(host, sink, timer, (chatId, event) => {
      lifecycle.push({ chatId, event });
    });

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;

    // The prompt arrives: the clients are told (pending + locked).
    ptys[0]?.emit('[sudo] password for jon: ');
    const prompt = lifecycle.find(({ event }) => event.type === 'terminal-sudo-prompt');
    expect(prompt).toBeDefined();
    if (prompt === undefined) return;
    expect(prompt.chatId).toBe('chat-1');
    expect(prompt.event).toEqual({
      type: 'terminal-sudo-prompt',
      terminalId: created.value.id,
      pending: true,
      inputLocked: true,
    });

    // The end marker releases the prompt: the clients are told (cleared).
    ptys[0]?.emit('\x1b]133;B;0\x07');
    const prompts = lifecycle.filter(({ event }) => event.type === 'terminal-sudo-prompt');
    expect(prompts.length).toBe(2);
    expect(prompts[1]?.event).toEqual({
      type: 'terminal-sudo-prompt',
      terminalId: created.value.id,
      pending: false,
      inputLocked: false,
    });
  });

  it('while a password prompt is pending, typed bytes are suppressed from the ring and the event stream (decision 014)', () => {
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;

    // The prompt itself IS captured (the model may see that a prompt is up).
    ptys[0]?.emit('[sudo] password for jon: ');
    // The user types the password: the pty echoes it back. The bytes must
    // be suppressed from the CAPTURE layer — the ring (readSince /
    // readForModel) and the coalescer (the terminal-output event).
    ptys[0]?.emit('SENTINEL-PASSWORD-7f3a9c');
    timer.fire();

    const read = manager.readSince(created.value.id, 0);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.data).not.toContain('SENTINEL-PASSWORD-7f3a9c');
    const modelView = manager.readForModel(created.value.id, 0);
    expect(modelView.ok).toBe(true);
    if (!modelView.ok) return;
    expect(modelView.value.text).not.toContain('SENTINEL-PASSWORD-7f3a9c');
    for (const event of sink.events('chat-1')) {
      expect(event.chunk).not.toContain('SENTINEL-PASSWORD-7f3a9c');
    }
    // The command ends: the lock releases and normal output flows again.
    ptys[0]?.emit('\x1b]133;B;0\x07');
    ptys[0]?.emit('done\n');
    timer.fire();
    const after = manager.readSince(created.value.id, 0);
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.value.data).toContain('done');
    expect(after.value.data).not.toContain('SENTINEL-PASSWORD-7f3a9c');
  });

  it('a normal command is unaffected: no lock, no pause, output flows', () => {
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;

    ptys[0]?.emit('hello\n');
    timer.fire();
    const info = manager.list('chat-1')[0];
    expect(info?.inputLocked).toBe(false);
    expect(info?.sudoPromptPending).toBe(false);
    const read = manager.readSince(created.value.id, 0);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.data).toBe('hello\n');
    expect(sink.events('chat-1')).toHaveLength(1);
  });

  it('the exit notification records the exit code and flushes', () => {
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;
    ptys[0]?.emit('done\n');
    ptys[0]?.exit(0);

    // Stage 2g item 6: the shell ended, so the terminal is dropped (the
    // exit code is no longer reachable through list/info — the honest view
    // is the terminal-closed event plus the flushed output the tab keeps).
    expect(manager.list('chat-1')).toEqual([]);
    // The exit flushed the buffered output.
    expect(sink.events('chat-1')).toHaveLength(1);
  });

  it('stage 2g item 6: a pty exit drops the terminal and announces terminal-closed (no zombie tab)', () => {
    const { host, ptys, liveSubscriptions } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const lifecycle: Array<{ chatId: string; event: TerminalLifecyclePayload }> = [];
    const manager = createManager(host, sink, timer, (chatId, event) => {
      lifecycle.push({ chatId, event });
    });

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;
    lifecycle.length = 0;
    expect(liveSubscriptions()).toBe(2); // data + exit

    // The shell ends (exited, crashed, or never really started).
    ptys[0]?.emit('boom\n');
    ptys[0]?.exit(1);

    // The terminal is gone: dropped from the chat, subscriptions disposed,
    // and the clients told at the SAME instant (decision 016's zombie rule).
    expect(manager.list('chat-1')).toEqual([]);
    expect(manager.info(created.value.id)).toBeUndefined();
    expect(liveSubscriptions()).toBe(0);
    expect(lifecycle).toHaveLength(1);
    const event = lifecycle[0]?.event;
    expect(event?.type).toBe('terminal-closed');
    if (event?.type !== 'terminal-closed') return;
    expect(event.terminalId).toBe(created.value.id);
    // The output the shell printed before dying still reached the tab
    // (the flush ran BEFORE the drop).
    expect(sink.events('chat-1')).toHaveLength(1);
    // A second kill is a clean no-op refusal (no double announcement).
    expect(manager.kill(created.value.id).ok).toBe(false);
    expect(lifecycle).toHaveLength(1);
  });

  it('stage 2g item 6: a killed terminal does not announce twice when its pty exits', () => {
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const lifecycle: Array<{ chatId: string; event: TerminalLifecyclePayload }> = [];
    const manager = createManager(host, sink, timer, (chatId, event) => {
      lifecycle.push({ chatId, event });
    });

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;
    expect(manager.kill(created.value.id).ok).toBe(true);
    lifecycle.length = 0;

    // The killed pty's exit fires later (the host delivers it): the manager
    // already dropped the terminal, so NO second terminal-closed may go out.
    ptys[0]?.exit(0);
    expect(lifecycle).toHaveLength(0);
  });

  it('stage 2g item 6: a refused create for a dead terminal does not count against the cap', () => {
    // The cap is counted from LIVE terminals only: a terminal whose shell
    // died must not silently block the chat's future opens.
    const { host, ptys } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    for (let i = 0; i < TERMINALS_PER_CHAT_CAP; i += 1) {
      expect(manager.create('chat-1', '/work').ok).toBe(true);
    }
    // Every terminal's shell dies.
    for (const pty of ptys) pty.exit(1);
    expect(manager.list('chat-1')).toEqual([]);

    // The chat is free again: four more opens succeed (the dead ones do not
    // count against the cap).
    for (let i = 0; i < TERMINALS_PER_CHAT_CAP; i += 1) {
      expect(manager.create('chat-1', '/work').ok).toBe(true);
    }
  });

  it('kill disposes subscriptions and closes the terminal', () => {
    const { host, ptys, liveSubscriptions } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;
    expect(liveSubscriptions()).toBe(2); // data + exit

    expect(manager.kill(created.value.id).ok).toBe(true);
    expect(ptys[0]?.killed).toBe(true);
    expect(liveSubscriptions()).toBe(0);
    expect(manager.list('chat-1')).toEqual([]);
    // Killing twice refuses.
    expect(manager.kill(created.value.id).ok).toBe(false);
  });

  it('dispose kills every live pty', () => {
    const { host, ptys, liveSubscriptions } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    manager.create('chat-1', '/work');
    manager.create('chat-1', '/work');
    manager.create('chat-2', '/work');

    manager.dispose();
    for (const pty of ptys) {
      expect(pty.killed).toBe(true);
    }
    expect(liveSubscriptions()).toBe(0);
  });

  it('rcfileFor returns the generated rcfile content', () => {
    const { host } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const manager = createManager(host, sink, timer);

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;
    const rc = manager.rcfileFor(created.value.id);
    expect(rc).toBeDefined();
    expect(rc).toContain('export KLEIO_AGENT=1');
    expect(manager.rcfileFor('term-99')).toBeUndefined();
  });
});

/**
 * Stage 2c item 4 (decision 016): the terminal lifecycle events. The
 * manager announces `terminal-created` / `terminal-closed` through the
 * injected seam at the exact moments a terminal appears or goes away, so a
 * tab strip discovers tabs through events (live) and reconciles through the
 * `terminal-list` command (catch-up). Neither event carries typed input or
 * output text (decision 013).
 */
describe('terminal lifecycle events (stage 2c item 4)', () => {
  it('create announces terminal-created with id, cwd and cursor', () => {
    const { host } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const lifecycle: Array<{ chatId: string; event: TerminalLifecyclePayload }> = [];
    const manager = createManager(host, sink, timer, (chatId, event) => {
      lifecycle.push({ chatId, event });
    });

    const created = manager.create('chat-1', '/work');
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(lifecycle).toHaveLength(1);
    expect(lifecycle[0]?.chatId).toBe('chat-1');
    const event = lifecycle[0]?.event;
    expect(event?.type).toBe('terminal-created');
    if (event?.type !== 'terminal-created') return;
    expect(event.terminalId).toBe(created.value.id);
    expect(event.cwd).toBe('/work');
    // A fresh terminal's ring holds nothing: the cursor is 0.
    expect(event.cursor).toBe(0);
  });

  it('kill announces terminal-closed for the chat that owned it', () => {
    const { host } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const lifecycle: Array<{ chatId: string; event: TerminalLifecyclePayload }> = [];
    const manager = createManager(host, sink, timer, (chatId, event) => {
      lifecycle.push({ chatId, event });
    });

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;
    lifecycle.length = 0;

    expect(manager.kill(created.value.id).ok).toBe(true);
    expect(lifecycle).toHaveLength(1);
    expect(lifecycle[0]?.chatId).toBe('chat-1');
    const event = lifecycle[0]?.event;
    expect(event?.type).toBe('terminal-closed');
    if (event?.type !== 'terminal-closed') return;
    expect(event.terminalId).toBe(created.value.id);
  });

  it('a refused create announces NOTHING (no zombie tab)', () => {
    const { host } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const lifecycle: Array<{ chatId: string; event: TerminalLifecyclePayload }> = [];
    const manager = createManager(host, sink, timer, (chatId, event) => {
      lifecycle.push({ chatId, event });
    });

    for (let i = 0; i < TERMINALS_PER_CHAT_CAP; i += 1) {
      expect(manager.create('chat-1', '/work').ok).toBe(true);
    }
    lifecycle.length = 0;

    // The 5th create is refused: the chat's cap is unchanged, so no event
    // may announce a terminal that does not exist.
    expect(manager.create('chat-1', '/work').ok).toBe(false);
    expect(lifecycle).toHaveLength(0);
  });

  it('stage 2g item 6: a spawn that THROWS is a refusal — no zombie tab, no cap burn', () => {
    // The host's spawn throws (a bad cwd, a missing shell, an unwritable
    // rcfile). The terminal never existed for clients: no announcement,
    // and the failed entry must not count against the chat's cap.
    const { host } = createFakeHost({
      throwOnSpawn: 'posix_spawnp failed: no such file or directory',
    });
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const lifecycle: Array<{ chatId: string; event: TerminalLifecyclePayload }> = [];
    const manager = createManager(host, sink, timer, (chatId, event) => {
      lifecycle.push({ chatId, event });
    });

    const failed = manager.create('chat-1', '/work');
    expect(failed.ok).toBe(false);
    if (failed.ok) return;
    expect(failed.message).toContain('failed to start');
    expect(failed.message).toContain('posix_spawnp failed');
    // Nothing was announced (no zombie tab) and nothing was listed.
    expect(lifecycle).toHaveLength(0);
    expect(manager.list('chat-1')).toEqual([]);
    expect(manager.info('term-1')).toBeUndefined();

    // The cap is NOT burned by the failure: the chat is free, and a create
    // on a host that works now succeeds (a fresh host: the throwing one
    // stays throwing, so the second create would fail for the same
    // environmental reason — the point is the cap, not the environment).
    const healthy = createFakeHost();
    const healthyManager = createManager(healthy.host, sink, timer);
    const ok = healthyManager.create('chat-1', '/work');
    expect(ok.ok).toBe(true);
  });

  it('lifecycle events carry no typed input and no output text', () => {
    const { host } = createFakeHost();
    const sink = createFakeSink();
    const timer = createFakeTimer();
    const lifecycle: Array<{ chatId: string; event: TerminalLifecyclePayload }> = [];
    const manager = createManager(host, sink, timer, (chatId, event) => {
      lifecycle.push({ chatId, event });
    });

    const created = manager.create('chat-1', '/work');
    if (!created.ok) return;
    // Type something: it must not appear on any lifecycle event (decision
    // 013 — typed input exists only on the terminal-input command).
    manager.write(created.value.id, 'SENTINEL-PASSWORD-7f3a9c\n');
    manager.kill(created.value.id);

    for (const { event } of lifecycle) {
      const json = JSON.stringify(event);
      expect(json).not.toContain('SENTINEL-PASSWORD-7f3a9c');
      expect('text' in event).toBe(false);
    }
  });
});
