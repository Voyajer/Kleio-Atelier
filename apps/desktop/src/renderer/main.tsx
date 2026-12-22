import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App, ChatStore } from '@kleio/ui';

import {
  createDoctorBridge,
  createEmergencyStopBridge,
  createIpcConnection,
  createKonsoleImportBridge,
  createSecretsBridge,
  requireKleioApi,
} from './ipc-connection.js';
import './styles.css';

/**
 * Renderer entry. Builds the desktop `Connection` from the preload bridge,
 * creates the store and mounts the app. Stage 1 has one chat.
 */
function main(): void {
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing #root element');
  const api = requireKleioApi();
  const connection = createIpcConnection(api);
  const secrets = createSecretsBridge(api);
  const emergency = createEmergencyStopBridge(api);
  const doctor = createDoctorBridge(api);
  const konsole = createKonsoleImportBridge(api);
  const store = new ChatStore(connection, { agentId: 'main', chatId: 'main' }, secrets, emergency);

  createRoot(container).render(
    <StrictMode>
      <App store={store} doctor={doctor} konsoleImport={konsole.konsoleImport} />
    </StrictMode>,
  );
}

main();
