// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Stage 2a item 3: tray icon with a Stop Everything menu item.
 *
 * These tests mock the Electron tray API and verify that:
 * 1. The tray is created with a Stop Everything menu item.
 * 2. Clicking the menu item invokes the provided stop callback.
 * 3. If tray creation fails, we log and return null (graceful degradation).
 *
 * The Tray mock is a constructable class (not an arrow vi.fn) because
 * tray.ts calls `new Tray(...)`; arrow functions cannot be constructed.
 */

const mockTrayState = vi.hoisted(() => ({
  instances: [] as Array<{
    setToolTip: ReturnType<typeof vi.fn>;
    setContextMenu: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  }>,
  templates: [] as unknown[],
  failNext: false,
}));

vi.mock('electron', () => {
  class TrayMock {
    setToolTip = vi.fn();
    setContextMenu = vi.fn();
    destroy = vi.fn();

    constructor() {
      if (mockTrayState.failNext) {
        mockTrayState.failNext = false;
        throw new Error('No system tray support');
      }
      mockTrayState.instances.push(this);
    }
  }

  return {
    Tray: TrayMock,
    Menu: {
      buildFromTemplate: vi.fn((template: unknown) => {
        mockTrayState.templates.push(template);
        return { __menu: true };
      }),
    },
  };
});

import { createTray } from './tray.js';
import { Menu } from 'electron';

interface MenuItemTemplate {
  label: string;
  click: () => void;
}

describe('createTray (stage 2a item 3)', () => {
  beforeEach(() => {
    mockTrayState.instances = [];
    mockTrayState.templates = [];
    mockTrayState.failNext = false;
    vi.mocked(Menu.buildFromTemplate).mockClear();
  });

  it('creates a tray with a Stop Everything menu item', () => {
    const handle = createTray(vi.fn());

    expect(handle).not.toBeNull();
    expect(mockTrayState.instances).toHaveLength(1);
    expect(Menu.buildFromTemplate).toHaveBeenCalledTimes(1);

    const template = mockTrayState.templates[0] as MenuItemTemplate[];
    expect(template).toHaveLength(1);
    expect(template[0]?.label).toBe('Stop Everything');
    expect(typeof template[0]?.click).toBe('function');
  });

  it('invokes the stop callback when the menu item is clicked', () => {
    const stopCallback = vi.fn();
    createTray(stopCallback);

    const template = mockTrayState.templates[0] as MenuItemTemplate[];
    template[0]?.click();

    expect(stopCallback).toHaveBeenCalledTimes(1);
  });

  it('sets the tray tooltip and context menu', () => {
    createTray(vi.fn());

    const instance = mockTrayState.instances[0];
    expect(instance?.setToolTip).toHaveBeenCalledWith('Kleio — Stop everything');
    expect(instance?.setContextMenu).toHaveBeenCalledTimes(1);
  });

  it('returns a handle whose destroy() destroys the tray', () => {
    const handle = createTray(vi.fn());

    expect(handle).not.toBeNull();
    expect(typeof handle?.destroy).toBe('function');

    handle?.destroy();
    expect(mockTrayState.instances[0]?.destroy).toHaveBeenCalledTimes(1);
  });

  it('returns null and logs when tray creation fails', () => {
    mockTrayState.failNext = true;

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const handle = createTray(vi.fn());

    expect(handle).toBeNull();
    expect(consoleError).toHaveBeenCalledWith('[main] failed to create tray:', expect.any(Error));

    consoleError.mockRestore();
  });
});
