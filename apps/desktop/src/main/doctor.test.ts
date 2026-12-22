import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ensureCliBundle, cliBundlePath, repoRoot } from './build-cli.js';
import { checkModelServer, checkNodePty, defaultSettingsPath, runAllChecks } from './doctor.js';

/** The Electron binary, exactly like scripts/run-cli.mjs resolves it. */
const require = createRequire(import.meta.url);
const electronPath = require('electron') as string;

function runCli(args: string[]): { status: number | null; output: string } {
  const result = spawnSync(electronPath, [cliBundlePath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    timeout: 30_000,
  });

  if (result.error) throw result.error;
  return {
    status: result.status,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  };
}

/**
 * Prove the failure path in the same runtime the CLI uses: copy the built
 * doctor chunk into a temporary directory with no node_modules nearby, so its
 * lazy node-pty require genuinely cannot resolve. The repository's installed
 * node-pty is never modified.
 */
function runNodePtyFailureProbe(): { status: number | null; output: string } {
  const tempRoot = mkdtempSync(join(tmpdir(), 'kleio-doctor-pty-failure-'));
  const scriptPath = join(tempRoot, 'probe.cjs');

  try {
    const chunksDir = join(repoRoot, 'apps/desktop/out/main/chunks');
    const doctorChunk = readdirSync(chunksDir).find(
      (name) => name.startsWith('doctor-') && name.endsWith('.cjs'),
    );
    expect(doctorChunk, 'run `pnpm build` before this integration test').toBeDefined();
    const tempChunkPath = join(tempRoot, doctorChunk ?? 'doctor.cjs');
    copyFileSync(join(chunksDir, doctorChunk ?? ''), tempChunkPath);

    const script = `
      const { runAllChecks } = require(${JSON.stringify(tempChunkPath)});
      void runAllChecks({
        nodeVersion: 'v22.0.0',
        secretBackendName: 'kwallet6',
        execSyncImpl: (command) => {
          if (command.includes('which bash')) return '/usr/bin/bash\\n';
          if (command.includes('which socat')) return '/usr/bin/socat\\n';
          return '';
        },
        settingsPath: ${JSON.stringify(join(repoRoot, 'does-not-exist.json'))},
        runtimeDir: '/tmp/kleio-doctor-test',
        checkControlSocket: async () => true,
      }).then((checks) => {
        const check = checks.find((entry) => entry.name === 'node-pty');
        process.stdout.write(JSON.stringify(check));
        process.exitCode = check?.ok ? 1 : 0;
      }).catch((error) => {
        process.stderr.write(String(error));
        process.exitCode = 2;
      });
    `;
    writeFileSync(scriptPath, script, 'utf8');

    const result = spawnSync(electronPath, [scriptPath], {
      cwd: tempRoot,
      encoding: 'utf8',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '' },
      timeout: 30_000,
    });
    if (result.error) throw result.error;
    return {
      status: result.status,
      output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

describe('doctor module', () => {
  it('reports a node-pty load failure through the injected loader', () => {
    const check = checkNodePty({
      loadNodePty: () => {
        throw new Error('NODE_MODULE_VERSION mismatch');
      },
    });

    expect(check).toEqual({
      name: 'node-pty',
      ok: false,
      detail: 'Load failed: NODE_MODULE_VERSION mismatch',
      fix: 'pnpm run rebuild:native',
    });
  });

  it('runs all seven checks with injected external dependencies', async () => {
    const checks = await runAllChecks({
      nodeVersion: 'v22.0.0',
      secretBackendName: 'kwallet6',
      execSyncImpl: (command) => {
        if (command.includes('which bash')) return '/usr/bin/bash\n';
        if (command.includes('which socat')) return '/usr/bin/socat\n';
        return '';
      },
      loadNodePty: () => ({}),
      settingsPath: join(repoRoot, 'does-not-exist.json'),
      runtimeDir: '/tmp/kleio-doctor-test',
      checkControlSocket: async () => true,
    });

    expect(checks.map((check) => check.name)).toEqual([
      'Node.js version',
      'Keyring backend',
      'Bash shell',
      'node-pty',
      'Control socket',
      'socat',
      'Model server',
    ]);
    expect(checks.filter((check) => check.ok).map((check) => check.name)).toEqual([
      'Node.js version',
      'Keyring backend',
      'Bash shell',
      'node-pty',
      'Control socket',
      'socat',
    ]);
    expect(checks[6]?.ok).toBe(false);
  });

  it('defaults the model-server check to the app settings file', () => {
    // The CLI passes no settingsPath, so the check must read the same file
    // the app writes (XDG_CONFIG_HOME/kleio/settings.json), not a repo path.
    expect(defaultSettingsPath()).toBe(
      join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'kleio', 'settings.json'),
    );
  });

  it('reports a missing settings file with its path', async () => {
    const check = await checkModelServer({
      settingsPath: join(repoRoot, 'does-not-exist.json'),
      fetchImpl: async () => ({ models: [{ id: 'x' }] }),
    });
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('No saved settings found');
    expect(check.detail).toContain('does-not-exist.json');
  });

  it('reads the OpenAI-compatible data shape from the models response', async () => {
    // The real server answers {"object":"list","data":[...]}; the check must
    // not report "no models listed" for a healthy server (the bug the
    // follow-up found on this machine).
    const settingsPath = join(repoRoot, 'kleio-doctor-settings-test.json');
    writeFileSync(settingsPath, JSON.stringify({ provider: { baseUrl: 'http://fake:1/v1' } }));
    try {
      const check = await checkModelServer({
        settingsPath,
        fetchImpl: async () => ({ object: 'list', data: [{ id: 'Qwen4-35B-A3B' }] }),
      });
      expect(check.ok).toBe(true);
      expect(check.detail).toContain('Qwen4-35B-A3B');
    } finally {
      rmSync(settingsPath, { force: true });
    }
  });
});

describe('built Kleio CLI (spawned)', () => {
  it('runs under Electron Node and reports the real node-pty availability', () => {
    ensureCliBundle();
    expect(existsSync(cliBundlePath), 'run `pnpm build` before this integration test').toBe(true);

    const version = runCli(['--version']);
    expect(version.status).toBe(0);
    const runtime = JSON.parse(version.output.trim()) as {
      runtime: string;
      node: string;
      nodePty: string;
      electronRunAsNode: boolean;
    };
    expect(runtime.runtime).toMatch(/^electron:/);
    expect(runtime.node).toMatch(/^\d+\.\d+\.\d+$/);
    expect(runtime.nodePty).not.toBe('unavailable');
    expect(runtime.electronRunAsNode).toBe(true);

    const doctor = runCli(['doctor']);
    expect(doctor.output).toContain('Kleio Doctor — System Checks');
    expect(doctor.output).toContain('✓ node-pty: node-pty loaded successfully');
    expect(doctor.output.match(/[✓✗] /g)).toHaveLength(7);
  }, 45_000);

  it('reports a real missing native module as a failed node-pty check', () => {
    const probe = runNodePtyFailureProbe();
    expect(probe.status, probe.output).toBe(0);
    const check = JSON.parse(probe.output.trim()) as {
      name: string;
      ok: boolean;
      detail: string;
      fix?: string;
    };
    expect(check.name).toBe('node-pty');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('Load failed:');
    expect(check.fix).toBe('pnpm run rebuild:native');
  }, 45_000);
});
