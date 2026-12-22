/**
 * Stage 2g item 2: Konsole theme importer.
 *
 * Reads the user's Konsole profile and colorscheme files, parses them, and
 * maps them to the xterm theme format. Konsole stores:
 * - Profiles in ~/.local/share/konsole/*.profile (INI format)
 * - Color schemes in ~/.local/share/konsole/*.colorscheme or
 *   /usr/share/konsole/*.colorscheme (INI format)
 *
 * The parser is defensive: it never writes to Konsole's files, and it shows
 * a clear message when Konsole files are not found.
 */

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

/**
 * A parsed Konsole color scheme. Colors are in "r,g,b" format (0-255 each).
 */
export interface KonsoleColorScheme {
  background?: string;
  foreground?: string;
  color0?: string;
  color1?: string;
  color2?: string;
  color3?: string;
  color4?: string;
  color5?: string;
  color6?: string;
  color7?: string;
  color8?: string;
  color9?: string;
  color10?: string;
  color11?: string;
  color12?: string;
  color13?: string;
  color14?: string;
  color15?: string;
}

/**
 * A parsed Konsole profile. Includes the color scheme name and font.
 */
export interface KonsoleProfile {
  colorScheme?: string;
  font?: string;
}

/**
 * Parse a Konsole INI file into a key-value map.
 * Handles sections like [Background], [Color0], etc.
 */
function parseKonsoleIni(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  let currentSection = '';

  for (const line of content.split('\n')) {
    const trimmed = line.trim();

    // Skip empty lines and comments
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith(';')) {
      continue;
    }

    // Section header
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      currentSection = trimmed.slice(1, -1);
      continue;
    }

    // Key-value pair
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex > 0) {
      const key = trimmed.slice(0, eqIndex).trim();
      const value = trimmed.slice(eqIndex + 1).trim();
      // Store with section prefix if we're in a section
      const fullKey = currentSection ? `${currentSection}.${key}` : key;
      result[fullKey] = value;
    }
  }

  return result;
}

/**
 * Convert a Konsole color (r,g,b format) to hex (#rrggbb).
 * Returns undefined if the color is invalid.
 */
export function konsoleColorToHex(color: string): string | undefined {
  const parts = color.split(',').map((p) => p.trim());
  if (parts.length !== 3) return undefined;

  const [r, g, b] = parts.map((p) => {
    const num = parseInt(p, 10);
    return isNaN(num) ? 0 : Math.max(0, Math.min(255, num));
  }) as [number, number, number];

  const toHex = (n: number) => n.toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/**
 * Parse a Konsole colorscheme file into a KonsoleColorScheme.
 */
export function parseKonsoleColorScheme(content: string): KonsoleColorScheme {
  const ini = parseKonsoleIni(content);
  const scheme: KonsoleColorScheme = {};

  // Map the INI keys to our color scheme
  if (ini['Background.Color']) scheme.background = konsoleColorToHex(ini['Background.Color']);
  if (ini['Foreground.Color']) scheme.foreground = konsoleColorToHex(ini['Foreground.Color']);
  if (ini['Color0.Color']) scheme.color0 = konsoleColorToHex(ini['Color0.Color']);
  if (ini['Color1.Color']) scheme.color1 = konsoleColorToHex(ini['Color1.Color']);
  if (ini['Color2.Color']) scheme.color2 = konsoleColorToHex(ini['Color2.Color']);
  if (ini['Color3.Color']) scheme.color3 = konsoleColorToHex(ini['Color3.Color']);
  if (ini['Color4.Color']) scheme.color4 = konsoleColorToHex(ini['Color4.Color']);
  if (ini['Color5.Color']) scheme.color5 = konsoleColorToHex(ini['Color5.Color']);
  if (ini['Color6.Color']) scheme.color6 = konsoleColorToHex(ini['Color6.Color']);
  if (ini['Color7.Color']) scheme.color7 = konsoleColorToHex(ini['Color7.Color']);
  if (ini['Color8.Color']) scheme.color8 = konsoleColorToHex(ini['Color8.Color']);
  if (ini['Color9.Color']) scheme.color9 = konsoleColorToHex(ini['Color9.Color']);
  if (ini['Color10.Color']) scheme.color10 = konsoleColorToHex(ini['Color10.Color']);
  if (ini['Color11.Color']) scheme.color11 = konsoleColorToHex(ini['Color11.Color']);
  if (ini['Color12.Color']) scheme.color12 = konsoleColorToHex(ini['Color12.Color']);
  if (ini['Color13.Color']) scheme.color13 = konsoleColorToHex(ini['Color13.Color']);
  if (ini['Color14.Color']) scheme.color14 = konsoleColorToHex(ini['Color14.Color']);
  if (ini['Color15.Color']) scheme.color15 = konsoleColorToHex(ini['Color15.Color']);

  return scheme;
}

/**
 * Parse a Konsole profile file into a KonsoleProfile.
 */
export function parseKonsoleProfile(content: string): KonsoleProfile {
  const ini = parseKonsoleIni(content);
  const profile: KonsoleProfile = {};

  // The profile stores ColorScheme and Font at the top level or in a section.
  // Check both the top level and common section prefixes.
  if (ini['ColorScheme']) {
    profile.colorScheme = ini['ColorScheme'];
  } else if (ini['Desktop Entry.ColorScheme']) {
    profile.colorScheme = ini['Desktop Entry.ColorScheme'];
  }

  if (ini['Font']) {
    profile.font = ini['Font'];
  } else if (ini['Desktop Entry.Font']) {
    profile.font = ini['Desktop Entry.Font'];
  }

  return profile;
}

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

/**
 * Convert a KonsoleColorScheme to a TerminalTheme.
 * Maps the Konsole colors to xterm's theme format.
 * Returns undefined if the scheme is incomplete.
 */
export function konsoleSchemeToTheme(scheme: KonsoleColorScheme) {
  // We need at least background, foreground, and the 16 ANSI colors
  if (
    !scheme.background ||
    !scheme.foreground ||
    !scheme.color0 ||
    !scheme.color1 ||
    !scheme.color2 ||
    !scheme.color3 ||
    !scheme.color4 ||
    !scheme.color5 ||
    !scheme.color6 ||
    !scheme.color7 ||
    !scheme.color8 ||
    !scheme.color9 ||
    !scheme.color10 ||
    !scheme.color11 ||
    !scheme.color12 ||
    !scheme.color13 ||
    !scheme.color14 ||
    !scheme.color15
  ) {
    return undefined;
  }

  return {
    fontFamily: 'Monospace', // Default, can be overridden by profile
    fontSize: 13, // Default, can be overridden by profile
    colors: {
      background: scheme.background,
      foreground: scheme.foreground,
      cursor: scheme.foreground, // Use foreground as cursor color
      selection: scheme.color4, // Use blue as selection color
      black: scheme.color0,
      red: scheme.color1,
      green: scheme.color2,
      yellow: scheme.color3,
      blue: scheme.color4,
      magenta: scheme.color5,
      cyan: scheme.color6,
      white: scheme.color7,
      brightBlack: scheme.color8,
      brightRed: scheme.color9,
      brightGreen: scheme.color10,
      brightYellow: scheme.color11,
      brightBlue: scheme.color12,
      brightMagenta: scheme.color13,
      brightCyan: scheme.color14,
      brightWhite: scheme.color15,
    },
  };
}
