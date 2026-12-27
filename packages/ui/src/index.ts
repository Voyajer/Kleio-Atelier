export { App, type AppProps } from './App.js';
export { ChatView, type ChatViewProps } from './features/chat/ChatView.js';
export { ChatsPanel, type ChatsPanelProps } from './features/chat/ChatsPanel.js';
export { ContextMenu, type ContextMenuProps } from './features/chat/ContextMenu.js';
export {
  MENU_MARGIN,
  MENU_MAX_FRACTION,
  availableHeight,
  placeMenu,
  type MenuBox,
  type MenuPlacement,
  type MenuViewport,
} from './features/chat/menu-position.js';
export { TerminalView, type TerminalViewProps } from './features/terminal/TerminalView.js';
export {
  applyTerminalCreated,
  applyTerminalClosed,
  applyTerminalList,
  applyTerminalOutput,
  type TerminalTabUi,
} from './features/terminal/terminal-state.js';
export {
  SettingsForm,
  draftToConfig,
  type SettingsFormProps,
} from './features/settings/SettingsForm.js';
export {
  ChatStore,
  type ChatStoreState,
  type UiMessage,
  type SecretsBridge,
  type EmergencyStopBridge,
  type AttachmentRefUi,
  type AttachmentBridge,
} from './state/chat-store.js';
export { expectOk, type Connection } from './connection/connection.js';
export {
  createFakeConnection,
  type FakeConnection,
  type FakeConnectionOptions,
  type FakeTerminal,
} from './connection/fake-connection.js';
