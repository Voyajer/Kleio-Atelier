import { useEffect, useState } from 'react';

import type { ConnectionConfig } from '@kleio/protocol';

import { ChatView } from './features/chat/ChatView.js';
import { SettingsForm } from './features/settings/SettingsForm.js';
import type { ChatStore, ChatStoreState } from './state/chat-store.js';

export interface AppProps {
  store: ChatStore;
}

/**
 * Wires the store to the views. Stage 1 has one chat and a settings panel; the
 * docked workspace and chat list arrive in later stages.
 */
export function App({ store }: AppProps): React.ReactNode {
  const [state, setState] = useState<ChatStoreState>(() => store.getState());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [hasApiKey, setHasApiKey] = useState(false);
  const [secretWarning, setSecretWarning] = useState<string | undefined>(undefined);

  useEffect(() => {
    store.attach();
    const unsubscribe = store.subscribe(setState);
    void store.load();
    void store.hasApiKey().then(setHasApiKey);
    void store.secretBackend().then((backend) => {
      const parsed = JSON.parse(backend) as { backend: string; keyring: boolean };
      if (!parsed.keyring) {
        setSecretWarning(
          `Warning: the storage backend is "${parsed.backend}", not a real keyring. The key is stored in plain text on disk.`,
        );
      }
    });
    return () => {
      unsubscribe();
      store.detach();
    };
  }, [store]);

  const saveConfig = (config: ConnectionConfig): void => {
    void store.saveConfig(config);
  };

  /**
   * Probe the settings the form holds (stage 1.6 item 1). A key typed for the
   * test is handed to the core out-of-band for that probe only — it is not
   * written to the keyring and not saved, so `hasApiKey` is left alone.
   */
  const testConnection = async (config: ConnectionConfig, apiKey?: string): Promise<void> => {
    await store.setProbeApiKey(apiKey);
    await store.testConnection(config);
  };

  const setApiKey = (value: string): void => {
    void store.setApiKey(value).then(setHasApiKey);
  };

  const clearApiKey = (): void => {
    void store.clearApiKey().then(setHasApiKey);
  };

  return (
    <main className="app">
      <ChatView
        state={state}
        onSend={(text) => void store.send(text)}
        onRetry={() => void store.retry()}
        onStop={() => void store.stop()}
        onOpenSettings={() => setSettingsOpen(true)}
      />
      {settingsOpen && (
        <SettingsForm
          config={state.config}
          models={state.models}
          detectedContextSize={state.connectionState?.detectedContextSize}
          connectionState={state.connectionState}
          contextSizeDetectionFailed={state.connectionState?.contextSizeDetectionFailed}
          reachable={state.connectionState?.reachable ?? false}
          hasApiKey={hasApiKey}
          warning={secretWarning}
          onSave={saveConfig}
          onTest={(config, apiKey) => void testConnection(config, apiKey)}
          onRefreshModels={() => void store.listModels()}
          onSetApiKey={setApiKey}
          onClearApiKey={clearApiKey}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </main>
  );
}
