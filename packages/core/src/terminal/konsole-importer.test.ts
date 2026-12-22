// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
  parseKonsoleColorScheme,
  parseKonsoleProfile,
  konsoleColorToHex,
} from './konsole-importer.js';

/**
 * Stage 2g item 2: tests for the Konsole theme importer.
 *
 * These tests use sample Konsole files to verify the parser works correctly
 * with real-world Konsole configuration formats.
 */

describe('Konsole color parser', () => {
  it('converts Konsole r,g,b colors to hex', () => {
    expect(konsoleColorToHex('0,0,0')).toBe('#000000');
    expect(konsoleColorToHex('255,255,255')).toBe('#ffffff');
    expect(konsoleColorToHex('128,128,128')).toBe('#808080');
    expect(konsoleColorToHex('255,0,0')).toBe('#ff0000');
    expect(konsoleColorToHex('0,255,0')).toBe('#00ff00');
    expect(konsoleColorToHex('0,0,255')).toBe('#0000ff');
  });

  it('handles colors with spaces', () => {
    expect(konsoleColorToHex(' 0 , 0 , 0 ')).toBe('#000000');
    expect(konsoleColorToHex('255 , 128 , 0')).toBe('#ff8000');
  });

  it('clamps out-of-range values', () => {
    expect(konsoleColorToHex('300,-50,128')).toBe('#ff0080');
  });

  it('returns undefined for invalid colors', () => {
    expect(konsoleColorToHex('invalid')).toBeUndefined();
    expect(konsoleColorToHex('1,2')).toBeUndefined();
    expect(konsoleColorToHex('1,2,3,4')).toBeUndefined();
  });
});

describe('Konsole colorscheme parser', () => {
  it('parses a complete colorscheme file', () => {
    const content = `
[Background]
Color=0,0,0

[Foreground]
Color=255,255,255

[Color0]
Color=0,0,0

[Color1]
Color=255,0,0

[Color2]
Color=0,255,0

[Color3]
Color=255,255,0

[Color4]
Color=0,0,255

[Color5]
Color=255,0,255

[Color6]
Color=0,255,255

[Color7]
Color=255,255,255

[Color8]
Color=128,128,128

[Color9]
Color=255,128,128

[Color10]
Color=128,255,128

[Color11]
Color=255,255,128

[Color12]
Color=128,128,255

[Color13]
Color=255,128,255

[Color14]
Color=128,255,255

[Color15]
Color=255,255,255
`;

    const scheme = parseKonsoleColorScheme(content);

    expect(scheme.background).toBe('#000000');
    expect(scheme.foreground).toBe('#ffffff');
    expect(scheme.color0).toBe('#000000');
    expect(scheme.color1).toBe('#ff0000');
    expect(scheme.color2).toBe('#00ff00');
    expect(scheme.color3).toBe('#ffff00');
    expect(scheme.color4).toBe('#0000ff');
    expect(scheme.color5).toBe('#ff00ff');
    expect(scheme.color6).toBe('#00ffff');
    expect(scheme.color7).toBe('#ffffff');
    expect(scheme.color8).toBe('#808080');
    expect(scheme.color9).toBe('#ff8080');
    expect(scheme.color10).toBe('#80ff80');
    expect(scheme.color11).toBe('#ffff80');
    expect(scheme.color12).toBe('#8080ff');
    expect(scheme.color13).toBe('#ff80ff');
    expect(scheme.color14).toBe('#80ffff');
    expect(scheme.color15).toBe('#ffffff');
  });

  it('handles partial colorschemes (missing colors)', () => {
    const content = `
[Background]
Color=20,20,20

[Foreground]
Color=200,200,200

[Color0]
Color=0,0,0
`;

    const scheme = parseKonsoleColorScheme(content);

    expect(scheme.background).toBe('#141414');
    expect(scheme.foreground).toBe('#c8c8c8');
    expect(scheme.color0).toBe('#000000');
    expect(scheme.color1).toBeUndefined();
    expect(scheme.color15).toBeUndefined();
  });

  it('ignores comments and empty lines', () => {
    const content = `
# This is a comment
; This is also a comment

[Background]
Color=0,0,0

# Another comment

[Foreground]
Color=255,255,255
`;

    const scheme = parseKonsoleColorScheme(content);

    expect(scheme.background).toBe('#000000');
    expect(scheme.foreground).toBe('#ffffff');
  });
});

describe('Konsole profile parser', () => {
  it('parses a profile with ColorScheme and Font', () => {
    const content = `
[Desktop Entry]
ColorScheme=Breeze
Font=Monospace,12,-1,5,50,0,0,0,0,0

[Other Section]
Something=else
`;

    const profile = parseKonsoleProfile(content);

    expect(profile.colorScheme).toBe('Breeze');
    expect(profile.font).toBe('Monospace,12,-1,5,50,0,0,0,0,0');
  });

  it('handles profiles with missing fields', () => {
    const content = `
[Desktop Entry]
ColorScheme=DarkTheme
`;

    const profile = parseKonsoleProfile(content);

    expect(profile.colorScheme).toBe('DarkTheme');
    expect(profile.font).toBeUndefined();
  });

  it('ignores comments in profiles', () => {
    const content = `
# Comment
; Another comment

[Desktop Entry]
ColorScheme=LightTheme
Font=DejaVu Sans Mono,10,-1,5,50,0,0,0,0,0
`;

    const profile = parseKonsoleProfile(content);

    expect(profile.colorScheme).toBe('LightTheme');
    expect(profile.font).toBe('DejaVu Sans Mono,10,-1,5,50,0,0,0,0,0');
  });
});
