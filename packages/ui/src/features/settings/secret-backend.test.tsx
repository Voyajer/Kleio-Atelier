// @vitest-environment jsdom
/**
 * Stage 1.6 item 8: reading the secret backend must never throw.
 *
 * The old code was `JSON.parse(store.secretBackend()) as {backend, keyring}`
 * inside a `.then`, with no try/catch, no shape check and no narrowing. Three
 * replies reach it in practice and only one of them is the happy path:
 *
 *  1. the desktop shell's `JSON.stringify({backend, keyring, encryptionAvailable})`
 *     (`apps/desktop/src/main/index.ts`);
 *  2. the store's OWN default `'basic_text'`, returned when no bridge is
 *     injected — which is NOT JSON and threw on every test and headless run;
 *  3. anything else a broken bridge or a future shape change produces.
 *
 * The unit tests below pin the three readings. The `App` tests at the bottom pin
 * the end that the user sees: a warning appears when it should and nothing
 * throws when it should not.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

import { App } from '../../App.js';
import { createFakeConnection } from '../../connection/fake-connection.js';
import { ChatStore, type SecretsBridge } from '../../state/chat-store.js';
import { readSecretBackend, secretBackendWarning } from './secret-backend.js';

describe('readSecretBackend', () => {
  it('reads the shape the main process sends', () => {
    const reading = readSecretBackend(
      JSON.stringify({ backend: 'basic_text', keyring: false, encryptionAvailable: true }),
    );
    expect(reading).toEqual({ kind: 'report', report: { backend: 'basic_text', keyring: false } });
    expect(secretBackendWarning(reading)).toBe(
      'Warning: the storage backend is "basic_text", not a real keyring. The key is stored in plain text on disk.',
    );
  });

  it('stays quiet when the backend really is a keyring', () => {
    const reading = readSecretBackend(
      JSON.stringify({ backend: 'kwallet', keyring: true, encryptionAvailable: true }),
    );
    expect(reading).toEqual({ kind: 'report', report: { backend: 'kwallet', keyring: true } });
    expect(secretBackendWarning(reading)).toBeUndefined();
  });

  it('does NOT throw on a reply that is not JSON', () => {
    // The regression: `JSON.parse('basic_text')` threw a SyntaxError inside a
    // `.then`, which became an unhandled rejection and showed no warning.
    const reading = readSecretBackend('basic_text');
    expect(reading).toEqual({ kind: 'no-bridge' });
    expect(() => secretBackendWarning(reading)).not.toThrow();
  });

  it('does NOT throw on JSON of the wrong shape, and warns instead of guessing', () => {
    // A wrong-shaped reply must not be read as "keyring: true" — that would
    // hide the very problem the warning exists for (decision 001).
    const wrongKeys = readSecretBackend(JSON.stringify({ name: 'kwallet', real: true }));
    expect(wrongKeys.kind).toBe('unreadable');
    expect(secretBackendWarning(wrongKeys)).toContain('could not be read');

    const wrongTypes = readSecretBackend(JSON.stringify({ backend: 'kwallet', keyring: 'yes' }));
    expect(wrongTypes.kind).toBe('unreadable');

    const missingKeyring = readSecretBackend(JSON.stringify({ backend: 'kwallet' }));
    expect(missingKeyring.kind).toBe('unreadable');

    const notAnObject = readSecretBackend(JSON.stringify(['basic_text']));
    expect(notAnObject.kind).toBe('unreadable');

    const bareJsonString = readSecretBackend(JSON.stringify('basic_text'));
    expect(bareJsonString.kind).toBe('unreadable');
  });

  it('treats the no-bridge default as an absence, not as a plain-text warning', () => {
    // `ChatStore.secretBackend()` returns the plain string 'basic_text' when no
    // bridge is injected. That is a test or a headless host, not a desktop
    // session storing keys in plain text, so it gets NO warning. This is a
    // deliberate choice, recorded here and in docs/PROGRESS.md: warning on the
    // no-bridge path would be noise about a configuration the user cannot change,
    // and would have masked the real defect (the throw) behind a message.
    expect(readSecretBackend('basic_text')).toEqual({ kind: 'no-bridge' });
    expect(secretBackendWarning(readSecretBackend('basic_text'))).toBeUndefined();
  });
});

/** A store whose bridge returns whatever `reply` says. */
function storeWithBackend(reply: string): ChatStore {
  const secrets: SecretsBridge = {
    hasApiKey: () => Promise.resolve(false),
    setSecret: () => Promise.resolve(true),
    secretBackend: () => Promise.resolve(reply),
  };
  const store = new ChatStore(
    createFakeConnection(),
    { agentId: 'main', chatId: 'chat-1' },
    secrets,
  );
  store.attach();
  return store;
}

/** Render the app and open Settings, where the warning lives. */
async function renderWithSettings(store: ChatStore): Promise<void> {
  render(<App store={store} />);
  const open = await waitFor(() => screen.getByRole('button', { name: 'Settings' }));
  open.click();
}

describe('App: the secret-backend warning', () => {
  afterEach(cleanup);

  it('shows the plain-text warning for a non-keyring backend', async () => {
    const store = storeWithBackend(
      JSON.stringify({ backend: 'basic_text', keyring: false, encryptionAvailable: false }),
    );
    await renderWithSettings(store);
    await waitFor(() => {
      expect(screen.getByText(/not a real keyring/)).toBeTruthy();
    });
  });

  it('shows no warning for a real keyring', async () => {
    const store = storeWithBackend(
      JSON.stringify({ backend: 'kwallet', keyring: true, encryptionAvailable: true }),
    );
    await renderWithSettings(store);
    // Wait for the store's read to have landed (the form renders either way),
    // then assert the absence.
    await waitFor(() => {
      expect(screen.getByRole('region', { name: 'Connection settings' })).toBeTruthy();
    });
    expect(screen.queryByText(/not a real keyring/)).toBeNull();
    expect(screen.queryByText(/could not be read/)).toBeNull();
  });

  it('NEVER throws on a malformed reply, and says so instead', async () => {
    const store = storeWithBackend('<!DOCTYPE html> not json');
    await renderWithSettings(store);
    await waitFor(() => {
      expect(screen.getByText(/could not be read/)).toBeTruthy();
    });
  });

  it('NEVER throws on the no-bridge default, and shows no warning', async () => {
    // No bridge at all: `ChatStore.secretBackend()` falls back to 'basic_text'.
    const store = new ChatStore(createFakeConnection(), { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    await renderWithSettings(store);
    await waitFor(() => {
      expect(screen.getByRole('region', { name: 'Connection settings' })).toBeTruthy();
    });
    expect(screen.queryByText(/not a real keyring/)).toBeNull();
    expect(screen.queryByText(/could not be read/)).toBeNull();
  });
});
