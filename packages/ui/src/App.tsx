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

  useEffect(() => {
    store.attach();
    const unsubscribe = store.subscribe(setState);
    void store.load();
    return () => {
      unsubscribe();
      store.detach();
    };
  }, [store]);

  const saveConfig = (config: ConnectionConfig): void => {
    void store.saveConfig(config);
  };

  return (
    <main className="app">
      <ChatView
        state={state}
        onSend={(text) => void store.send(text)}
        onStop={() => void store.stop()}
        onOpenSettings={() => setSettingsOpen(true)}
      />
      {settingsOpen && (
        <SettingsForm
          config={state.config}
          models={state.models}
          detectedContextSize={state.connectionState?.detectedContextSize}
          reachable={state.connectionState?.reachable ?? false}
          onSave={saveConfig}
          onTest={() => void store.testConnection()}
          onRefreshModels={() => void store.listModels()}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </main>
  );
}
