/**
 * The REAL PTY host (stage 2c item 1, decision 011).
 *
 * This is the desktop side of the injected boundary: `@kleio/core` owns the
 * terminal manager's LOGIC and never imports node-pty (core compiles with no
 * Node lib and no Electron, decision 008); the native binding lives HERE, in
 * the utility process, on Electron's ABI (rebuilt by `pnpm run
 * rebuild:native`). The manager drives this through the tiny `PtyHost`
 * interface — spawn, write, resize, interrupt, kill, onData/onExit, dispose —
 * and nothing else may leak through it.
 *
 * The host also WRITES the rcfile the manager generated: the core produces the
 * STRING (rcfile.ts is pure), and this host puts it on disk under the kleio
 * data dir (`~/.local/share/kleio/terminal/rc-<terminalId>.sh`) before bash is
 * spawned with `--rcfile`. Two responsibilities, one place: the native side.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import type { PtyHandle, PtyHost, PtySubscription } from '@kleio/core';
import { generateRcfile } from '@kleio/core';
import * as nodePty from 'node-pty';

/** One spawned pty, as this host holds it. */
interface ManagedPty {
  readonly pty: nodePty.IPty;
  /** The terminal id this pty belongs to (from the manager's spawn env). */
  readonly terminalId: string;
  readonly dataDisposers: Array<() => void>;
  readonly exitDisposers: Array<() => void>;
}

/**
 * Create the real node-pty host. `dataDir` is the kleio data dir
 * (`~/.local/share/kleio`): the rcfile is written under it, one file per
 * terminal, before the shell spawns.
 */
export function createNodePtyHost(dataDir: string): PtyHost {
  /** Live ptys by handle. */
  const ptys = new Map<PtyHandle, ManagedPty>();
  let nextHandle = 1;

  /** Write the manager-generated rcfile for one terminal under the data dir. */
  const writeRcfile = (terminalId: string): void => {
    const path = `${dataDir}/terminal/rc-${terminalId}.sh`;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, generateRcfile({ dataDir, terminalId }), 'utf8');
  };

  return {
    spawn(options) {
      // The manager puts the terminal id in the env it passes (manager.ts
      // spawn): KLEIO_TERMINAL_ID. The host reads it back to name the rcfile.
      const terminalId = options.env.KLEIO_TERMINAL_ID ?? `pty-${String(nextHandle)}`;
      writeRcfile(terminalId);

      const pty = nodePty.spawn(options.file, options.args, {
        name: options.env.TERM ?? 'xterm-256color',
        cols: options.cols,
        rows: options.rows,
        cwd: options.cwd,
        env: options.env,
        // The host decodes utf8 itself: the manager's ring counts utf8 bytes
        // and the protocol carries strings, so the pty must hand over strings,
        // not Buffers.
        encoding: 'utf8',
      });

      const handle: PtyHandle = { id: nextHandle, pty };
      nextHandle += 1;
      ptys.set(handle, { pty, terminalId, dataDisposers: [], exitDisposers: [] });
      return handle;
    },

    write(handle, data) {
      const managed = ptys.get(handle);
      if (managed === undefined) return;
      // Typed input rides the pty and is recorded NOWHERE (decision 013):
      // no log, no event, no history — this host never stores `data`.
      managed.pty.write(data);
    },

    resize(handle, cols, rows) {
      const managed = ptys.get(handle);
      if (managed === undefined) return;
      managed.pty.resize(cols, rows);
    },

    interrupt(handle) {
      const managed = ptys.get(handle);
      if (managed === undefined) return;
      // Ctrl-C to the FOREGROUND job only: SIGHUP-style kill would close the
      // shell, which DESIGN.md forbids ("leave shells open"). node-pty 1.x
      // has no interrupt() of its own, so the host writes the raw Ctrl-C byte
      // to the pty — the shell's tty driver turns it into SIGINT for the
      // foreground process group.
      managed.pty.write('\x03');
    },

    kill(handle) {
      const managed = ptys.get(handle);
      if (managed === undefined) return;
      // node-pty 1.x has no dispose(); kill() closes the pty. The exit event
      // still fires, and the manager's onExit handler records the code.
      try {
        managed.pty.kill();
      } catch {
        // Already dead: killing twice is not an error here.
      }
      ptys.delete(handle);
    },

    onData(handle, callback) {
      const managed = ptys.get(handle);
      if (managed === undefined) throw new Error('onData for an unknown pty');
      const disposable = managed.pty.onData((data) => {
        callback(data);
      });
      const disposer = () => {
        disposable.dispose();
      };
      managed.dataDisposers.push(disposer);
      return { handle, kind: 'data' as const };
    },

    onExit(handle, callback) {
      const managed = ptys.get(handle);
      if (managed === undefined) throw new Error('onExit for an unknown pty');
      const disposable = managed.pty.onExit(({ exitCode }) => {
        callback(exitCode);
      });
      const disposer = () => {
        disposable.dispose();
      };
      managed.exitDisposers.push(disposer);
      return { handle, kind: 'exit' as const };
    },

    dispose(subscription) {
      const sub = subscription as { handle: PtyHandle; kind: 'data' | 'exit' };
      const managed = ptys.get(sub.handle);
      if (managed === undefined) return;
      const disposers = sub.kind === 'data' ? managed.dataDisposers : managed.exitDisposers;
      const disposer = disposers.pop();
      disposer?.();
    },
  };
}

/** Exported for tests: the subscription shape this host returns. */
export type NodePtySubscription = PtySubscription;
