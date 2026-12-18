import { useEffect, useState } from 'react';
import type { ConnectionConfig } from '@kleio/protocol';

export interface SettingsFormProps {
  config: ConnectionConfig | undefined;
  models: string[];
  detectedContextSize: number | undefined;
  reachable: boolean;
  /** Called with the config; blank fields are already removed. */
  onSave: (config: ConnectionConfig) => void;
  onTest: () => void;
  onRefreshModels: () => void;
  onClose: () => void;
}

/** What the form holds while the user is typing. Empty string means "not set". */
interface Draft {
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: string;
  contextSize: string;
}

const EMPTY_DRAFT: Draft = {
  baseUrl: 'http://localhost:8888/v1',
  apiKey: '',
  model: '',
  temperature: '',
  contextSize: '',
};

function toDraft(config: ConnectionConfig | undefined): Draft {
  if (!config) return EMPTY_DRAFT;
  return {
    baseUrl: config.provider.baseUrl,
    apiKey: config.provider.apiKey ?? '',
    model: config.model,
    temperature: config.temperature === undefined ? '' : String(config.temperature),
    contextSize: config.contextSize === undefined ? '' : String(config.contextSize),
  };
}

/**
 * Build a config from the draft, dropping anything left blank so the server
 * default applies (STAGE-1.md: "Blank settings are not sent").
 */
export function draftToConfig(draft: Draft): ConnectionConfig {
  const provider: ConnectionConfig['provider'] = {
    id: 'unsloth',
    name: 'Unsloth Studio',
    type: 'openai-compatible',
    baseUrl: draft.baseUrl.trim(),
  };
  const key = draft.apiKey.trim();
  if (key.length > 0) provider.apiKey = key;

  const config: ConnectionConfig = { provider, model: draft.model.trim() };

  const temperature = Number(draft.temperature);
  if (draft.temperature.trim().length > 0 && Number.isFinite(temperature)) {
    config.temperature = temperature;
  }

  const contextSize = Number(draft.contextSize);
  if (draft.contextSize.trim().length > 0 && Number.isInteger(contextSize) && contextSize > 0) {
    config.contextSize = contextSize;
  }

  return config;
}

export function SettingsForm({
  config,
  models,
  detectedContextSize,
  reachable,
  onSave,
  onTest,
  onRefreshModels,
  onClose,
}: SettingsFormProps): React.ReactNode {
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

  const save = (): void => {
    if (draft.baseUrl.trim().length === 0) {
      setMessage('Base URL is required.');
      return;
    }
    onSave(draftToConfig(draft));
    setMessage('Saved.');
  };

  return (
    <div className="settings-overlay">
      <section className="settings-form" aria-label="Connection settings">
        <header>
          <h2>Settings</h2>
          <span className={`probe ${reachable ? 'probe-ok' : 'probe-bad'}`}>
            {reachable ? 'Server reachable' : 'Server not reached yet'}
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

        <label>
          API key
          <input
            type="password"
            value={draft.apiKey}
            onChange={(event) => set('apiKey', event.target.value)}
            placeholder="leave blank for a local server"
          />
        </label>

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
            placeholder={
              detectedContextSize === undefined
                ? 'not detected, type it'
                : `detected: ${detectedContextSize}`
            }
            inputMode="numeric"
          />
        </label>

        {message && <p className="settings-message">{message}</p>}

        <footer>
          <button type="button" onClick={onTest}>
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
