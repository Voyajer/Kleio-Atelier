import { useEffect, useState } from 'react';
import {
  IDLE_TIMEOUT_DEFAULT_SECONDS,
  IDLE_TIMEOUT_MAX_SECONDS,
  IDLE_TIMEOUT_MIN_SECONDS,
  type ConnectionConfig,
  type ConnectionState,
} from '@kleio/protocol';

export interface SettingsFormProps {
  config: ConnectionConfig | undefined;
  models: string[];
  detectedContextSize: number | undefined;
  /**
   * The last probe's connection state, used to tell "server not reached"
   * apart from "server reached but still processing" (stage 1.5 item 4).
   */
  connectionState: ConnectionState | undefined;
  /**
   * True when the probe reached the server but no context size could be read
   * (llama.cpp's /props may not be passed through — DESIGN.md section 4). The
   * form then says detection failed and manual entry is the way forward.
   */
  contextSizeDetectionFailed: boolean | undefined;
  reachable: boolean;
  /**
   * Whether an API key is currently stored in the system keyring. The UI never
   * receives the key itself, only this boolean (DESIGN.md section 4).
   */
  hasApiKey: boolean;
  /** True when the storage backend is not a real keyring (basic_text). */
  warning?: string;
  /** Called with the config; blank fields are already removed. */
  onSave: (config: ConnectionConfig) => void;
  /**
   * Probe the settings the form currently holds (stage 1.6 item 1). Called with
   * the DRAFT as a config, so the probe describes what the user typed rather
   * than what was saved. Any key typed in the field is passed alongside it and
   * is used for this probe only — it is never saved (DESIGN.md section 4).
   */
  onTest: (config: ConnectionConfig, apiKey?: string) => void;
  onRefreshModels: () => void;
  /** Called with the key value to store in the keyring. Empty string clears it. */
  onSetApiKey: (value: string) => void;
  /** Called to clear the key from the keyring. */
  onClearApiKey: () => void;
  onClose: () => void;
}

/** What the form holds while the user is typing. Empty string means "not set". */
export interface Draft {
  baseUrl: string;
  model: string;
  temperature: string;
  contextSize: string;
  idleTimeoutSeconds: string;
}

const EMPTY_DRAFT: Draft = {
  baseUrl: 'http://localhost:8888/v1',
  model: '',
  temperature: '',
  contextSize: '',
  idleTimeoutSeconds: '',
};

function toDraft(config: ConnectionConfig | undefined): Draft {
  if (!config) return EMPTY_DRAFT;
  return {
    baseUrl: config.provider.baseUrl,
    model: config.model,
    temperature: config.temperature === undefined ? '' : String(config.temperature),
    contextSize: config.contextSize === undefined ? '' : String(config.contextSize),
    idleTimeoutSeconds:
      config.idleTimeoutSeconds === undefined ? '' : String(config.idleTimeoutSeconds),
  };
}

/**
 * Build a config from the draft, dropping anything left blank so the server
 * default applies (STAGE-1.md: "Blank settings are not sent"). The API key is
 * NOT here — it lives in the keyring and is delivered out-of-band.
 */
export function draftToConfig(draft: Draft): ConnectionConfig {
  const provider: ConnectionConfig['provider'] = {
    id: 'unsloth',
    name: 'Unsloth Studio',
    type: 'openai-compatible',
    baseUrl: draft.baseUrl.trim(),
  };

  const config: ConnectionConfig = { provider, model: draft.model.trim() };

  const temperature = Number(draft.temperature);
  if (draft.temperature.trim().length > 0 && Number.isFinite(temperature)) {
    config.temperature = temperature;
  }

  const contextSize = Number(draft.contextSize);
  if (draft.contextSize.trim().length > 0 && Number.isInteger(contextSize) && contextSize > 0) {
    config.contextSize = contextSize;
  }

  // Idle timeout: whole seconds inside the protocol's bounds. Blank, non-numeric
  // or out-of-range values are dropped so the default (300 s) applies rather
  // than sending something the core would reject (stage 1.5 item 4).
  const idleTimeoutSeconds = Number(draft.idleTimeoutSeconds);
  if (
    draft.idleTimeoutSeconds.trim().length > 0 &&
    Number.isInteger(idleTimeoutSeconds) &&
    idleTimeoutSeconds >= IDLE_TIMEOUT_MIN_SECONDS &&
    idleTimeoutSeconds <= IDLE_TIMEOUT_MAX_SECONDS
  ) {
    config.idleTimeoutSeconds = idleTimeoutSeconds;
  }

  return config;
}

export function SettingsForm({
  config,
  models,
  detectedContextSize,
  connectionState,
  contextSizeDetectionFailed,
  reachable,
  hasApiKey,
  warning,
  onSave,
  onTest,
  onRefreshModels,
  onSetApiKey,
  onClearApiKey,
  onClose,
}: SettingsFormProps): React.ReactNode {
  const [keyDraft, setKeyDraft] = useState('');
  const [draft, setDraft] = useState<Draft>(() => toDraft(config));
  const [message, setMessage] = useState<string | undefined>(undefined);

  // Pick up a detected context size once, but never overwrite what was typed.
  useEffect(() => {
    if (detectedContextSize === undefined) return;
    setDraft((previous) =>
      previous.contextSize.length > 0
        ? previous
        : { ...previous, contextSize: String(detectedContextSize) },
    );
  }, [detectedContextSize]);

  const set = (field: keyof Draft, value: string): void =>
    setDraft((previous) => ({ ...previous, [field]: value }));

  /**
   * What the last probe of the form's settings found (stage 1.6 item 1). The
   * existing `probe` / `probe-ok` / `probe-bad` presentation and the
   * `connectionState` fields carry all of it — `reachable`, `models`,
   * `detectedContextSize`, `contextSizeDetectionFailed`, `probeTimedOut`,
   * `error` — so nothing new is invented here.
   */
  const probedModels = connectionState?.models ?? [];
  const probedModelCount = connectionState ? probedModels.length : undefined;
  const contextSizePlaceholder =
    detectedContextSize === undefined
      ? 'not detected, type it'
      : `detected: ${detectedContextSize}`;

  /**
   * One line describing the context size the probe found, or a clear
   * "couldn't detect" state when it did not.
   */
  const detectionHint =
    detectedContextSize !== undefined
      ? undefined
      : contextSizeDetectionFailed === true
        ? "Couldn't detect the context size. Enter it manually."
        : undefined;

  const save = (): void => {
    if (draft.baseUrl.trim().length === 0) {
      setMessage('Base URL is required.');
      return;
    }
    onSave(draftToConfig(draft));
    setMessage('Saved.');
  };

  /**
   * Test the connection against WHAT THE FORM HOLDS, not the saved settings
   * (stage 1.6 item 1). A typed key rides along for this probe only and is
   * cleared from the field afterwards, exactly as "Set key" does.
   */
  const test = (): void => {
    if (draft.baseUrl.trim().length === 0) {
      setMessage('Base URL is required.');
      return;
    }
    const typedKey = keyDraft.trim();
    onTest(draftToConfig(draft), typedKey.length > 0 ? typedKey : undefined);
    if (typedKey.length > 0) setKeyDraft('');
    setMessage('Testing…');
  };

  return (
    <div className="settings-overlay">
      <section className="settings-form" aria-label="Connection settings">
        <header>
          <h2>Settings</h2>
          <span className={`probe ${reachable ? 'probe-ok' : 'probe-bad'}`}>
            {reachable
              ? 'Server reachable'
              : connectionState?.probeTimedOut
                ? 'Server is still processing a request'
                : 'Server not reached yet'}
          </span>
        </header>

        <label>
          Base URL
          <input
            value={draft.baseUrl}
            onChange={(event) => set('baseUrl', event.target.value)}
            placeholder="http://localhost:8888/v1"
          />
        </label>

        {warning && <p className="settings-warning">{warning}</p>}

        <label>
          API key
          <input
            type="password"
            value={keyDraft}
            onChange={(event) => setKeyDraft(event.target.value)}
            placeholder={
              hasApiKey ? 'key set, leave blank to keep' : 'leave blank for a local server'
            }
          />
          <button
            type="button"
            disabled={keyDraft.trim().length === 0}
            onClick={() => {
              // An empty field means "leave unchanged" — only a non-empty
              // value is ever sent. Clearing is the explicit Clear key button.
              const value = keyDraft.trim();
              if (value.length === 0) return;
              onSetApiKey(value);
              setKeyDraft('');
            }}
          >
            Set key
          </button>
          {hasApiKey && (
            <button type="button" onClick={onClearApiKey}>
              Clear key
            </button>
          )}
        </label>
        <p className="settings-hint">
          {hasApiKey ? 'Key set in the system keyring.' : 'No key set.'}
        </p>

        <label>
          Model
          <select value={draft.model} onChange={(event) => set('model', event.target.value)}>
            <option value="">(pick a model)</option>
            {models.map((model) => (
              <option key={model} value={model}>
                {model}
              </option>
            ))}
          </select>
          <button type="button" onClick={onRefreshModels}>
            Refresh models
          </button>
        </label>

        <label>
          Temperature
          <input
            value={draft.temperature}
            onChange={(event) => set('temperature', event.target.value)}
            placeholder="server default"
            inputMode="decimal"
          />
        </label>

        <label>
          Context size
          <input
            value={draft.contextSize}
            onChange={(event) => set('contextSize', event.target.value)}
            placeholder={contextSizePlaceholder}
            inputMode="numeric"
          />
        </label>
        {detectionHint && <p className="settings-hint">{detectionHint}</p>}
        {probedModelCount !== undefined && (
          <p className="settings-hint">{`The server listed ${probedModelCount} model${
            probedModelCount === 1 ? '' : 's'
          }.`}</p>
        )}

        <label>
          Idle timeout (seconds)
          <input
            value={draft.idleTimeoutSeconds}
            onChange={(event) => set('idleTimeoutSeconds', event.target.value)}
            placeholder={`default: ${IDLE_TIMEOUT_DEFAULT_SECONDS}`}
            inputMode="numeric"
          />
        </label>
        <p className="settings-hint">
          How long the server may stay silent before a reply is treated as stalled. The timer resets
          on every chunk, so a slow reply is not cut off. Between {IDLE_TIMEOUT_MIN_SECONDS} and{' '}
          {IDLE_TIMEOUT_MAX_SECONDS} seconds.
        </p>

        {message && <p className="settings-message">{message}</p>}

        <footer>
          <button type="button" onClick={test}>
            Test connection
          </button>
          <button type="button" className="primary" onClick={save}>
            Save
          </button>
          <button type="button" onClick={onClose}>
            Close
          </button>
        </footer>
      </section>
    </div>
  );
}
