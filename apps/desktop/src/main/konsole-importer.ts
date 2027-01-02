/**
 * Stage 2g item 2 / 4C fix item 3: the Node-dependent half of the Konsole
 * importer, next to the IPC handler that uses it (index.ts). The core keeps
 * only the PURE parsers (packages/core/src/terminal/konsole-importer.ts);
 * the filesystem lookups live here, in the main process, where Node types
 * are allowed (decision 008: the core never touches a filesystem).
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

import type { KonsoleColorScheme } from '@kleio/core';
import { parseKonsoleColorScheme } from '@kleio/core';

/**
 * Find the Konsole profile files in the user's home directory.
 * Returns the paths to the profile files found.
 */
export function findKonsoleProfiles(): string[] {
  const konsoleDir = join(homedir(), '.local', 'share', 'konsole');
  if (!existsSync(konsoleDir)) {
    return [];
  }

  try {
    const entries = readdirSync(konsoleDir);
    return entries
      .filter((name) => name.endsWith('.profile'))
      .map((name) => join(konsoleDir, name));
  } catch {
    // If we cannot read the directory, return an empty array.
    return [];
  }
}

/**
 * Find a Konsole colorscheme file by name.
 * Checks ~/.local/share/konsole/ first, then /usr/share/konsole/.
 */
export function findKonsoleColorScheme(name: string): string | undefined {
  const userDir = join(homedir(), '.local', 'share', 'konsole');
  const systemDir = '/usr/share/konsole';

  const userPath = join(userDir, `${name}.colorscheme`);
  if (existsSync(userPath)) {
    return userPath;
  }

  const systemPath = join(systemDir, `${name}.colorscheme`);
  if (existsSync(systemPath)) {
    return systemPath;
  }

  return undefined;
}

/**
 * Read and parse a Konsole colorscheme file.
 * Returns undefined if the file cannot be read or parsed.
 */
export function readKonsoleColorScheme(path: string): KonsoleColorScheme | undefined {
  try {
    if (!existsSync(path)) {
      return undefined;
    }
    const content = readFileSync(path, 'utf-8');
    return parseKonsoleColorScheme(content);
  } catch {
    return undefined;
  }
}
