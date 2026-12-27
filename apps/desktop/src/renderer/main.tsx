import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App, ChatStore } from '@kleio/ui';

import {
  createAttachmentBridge,
  createDoctorBridge,
  createEmergencyStopBridge,
  createExportBridge,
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
  const exporter = createExportBridge(api);
  // Stage 3c item 2: the attachment surface. Paste, drop and the attach
  // button hand the image BYTES here; the bridge goes through the preload to
  // the main process, which sniffs, caps, sanitizes, hashes and stores under
  // `<data>/attachments/<chat id>/`. The renderer never writes files.
  const attachmentBridge = createAttachmentBridge(api);
  const store = new ChatStore(
    connection,
    { agentId: 'main', chatId: 'main' },
    secrets,
    emergency,
    attachmentBridge,
  );

  createRoot(container).render(
    <StrictMode>
      <App
        store={store}
        doctor={doctor}
        konsoleImport={konsole.konsoleImport}
        exportChat={(chatId, format) => exporter.exportChat(chatId, format)}
        attachments={{
          save: (chatId, bytes, fileName) =>
            attachmentBridge.saveAttachment(chatId, bytes, fileName),
          read: (chatId, name) => attachmentBridge.readAttachment(chatId, name),
          removeChatAttachments: (chatId) => attachmentBridge.removeChatAttachments(chatId),
        }}
      />
    </StrictMode>,
  );
}

main();
