import { useState } from 'react';
import {
  IDLE_TIMEOUT_DEFAULT_SECONDS,
  IDLE_TIMEOUT_MAX_SECONDS,
  IDLE_TIMEOUT_MIN_SECONDS,
  effectiveContextSize,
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

/**
 * What the form holds while the user is typing. Empty string means "not set".
 *
 * `contextSizeOverride` is named for what it is: a value the USER typed. The
 * detected size is not part of the draft at all — it comes from the probe props
 * on every render, so a detection can never be mistaken for a typed value
 * (stage 1.6 item 2, decision 005).
 */
export interface Draft {
  baseUrl: string;
  model: string;
  temperature: string;
  contextSizeOverride: string;
  idleTimeoutSeconds: string;
}

const EMPTY_DRAFT: Draft = {
  baseUrl: 'http://localhost:8888/v1',
  model: '',
  temperature: '',
  contextSizeOverride: '',
  idleTimeoutSeconds: '',
};

function toDraft(config: ConnectionConfig | undefined): Draft {
  if (!config) return EMPTY_DRAFT;
  return {
    baseUrl: config.provider.baseUrl,
    model: config.model,
    temperature: config.temperature === undefined ? '' : String(config.temperature),
    contextSizeOverride:
      config.contextSizeOverride === undefined ? '' : String(config.contextSizeOverride),
    idleTimeoutSeconds:
      config.idleTimeoutSeconds === undefined ? '' : String(config.idleTimeoutSeconds),
  };
}

/**
 * The manual context size a typed field stands for: undefined when the field is
 * blank, not a whole number, or not positive. Blank means "use the detected
 * size", which is the ABSENCE of an override, not a value of its own.
 */
export function parseContextSizeOverride(field: string): number | undefined {
  if (field.trim().length === 0) return undefined;
  const value = Number(field);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

/** What the form says beside the context-size field. */
export interface ContextSizePresentation {
  /** Placeholder while the field is empty. */
  placeholder: string;
  /** True when a manual override is in force, so "Use detected" is offered. */
  hasOverride: boolean;
  /** "Detected: N" or "Using N (manual)" — never both, never ambiguous. */
  status: string | undefined;
  /** Only when an override is in force and nothing was detected. */
  note: string | undefined;
  /** The unchanged failure line: detection failed and nothing is masking it. */
  failure: string | undefined;
}

/**
 * Say plainly which number is in effect, and never blur the two together.
 *
 * Extracted from the component so the wording is testable on its own and the
 * component's complexity stays inside the lint budget (stage 1.6 item 2).
 */
export function contextSizePresentation(input: {
  typed: number | undefined;
  detected: number | undefined;
  detectionFailed: boolean | undefined;
}): ContextSizePresentation {
  const { typed, detected, detectionFailed } = input;
  const hasOverride = typed !== undefined;
  const effective = effectiveContextSize(
    hasOverride ? { contextSizeOverride: typed } : undefined,
    detected,
  );

  return {
    placeholder: detected === undefined ? 'not detected, type it' : `detected: ${detected}`,
    hasOverride,
    status: hasOverride
      ? `Using ${effective} (manual)`
      : detected !== undefined
        ? `Detected: ${detected}`
        : undefined,
    note:
      hasOverride && detected === undefined
        ? detectionFailed === true
          ? "Couldn't detect the context size, so the manual value is all there is. Clear it to go back to detection."
          : 'No value detected yet. Clearing the manual value uses whatever the server reports.'
        : undefined,
    // Shown only when nothing was detected AND no override is masking it, so
    // "the probe reached the server and read no size" stays distinguishable
    // from "no probe yet" (decision 005).
    failure:
      hasOverride || detected !== undefined || detectionFailed !== true
        ? undefined
        : "Couldn't detect the context size. Enter it manually.",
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

  // An empty field means "use the detected size", so NO override is written at
  // all — saving never invents one, and never writes a detected value (item 2).
  const contextSizeOverride = parseContextSizeOverride(draft.contextSizeOverride);
  if (contextSizeOverride !== undefined) {
    config.contextSizeOverride = contextSizeOverride;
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

  // No effect fills the context-size field from the probe. That was the bug:
  // a stale persisted value counted as "typed" and beat the real server for
  // ever. The field holds ONLY what the user typed, and the detected value is
  // shown beside it (below) through `effectiveContextSize`.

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

  const contextSize = contextSizePresentation({
    typed: parseContextSizeOverride(draft.contextSizeOverride),
    detected: detectedContextSize,
    detectionFailed: contextSizeDetectionFailed,
  });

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
          {/* The field is the MANUAL override, labelled as such: a number here
              is what the user typed, never what a probe read (decision 005). */}
          <input
            value={draft.contextSizeOverride}
            onChange={(event) => set('contextSizeOverride', event.target.value)}
            placeholder={contextSize.placeholder}
            inputMode="numeric"
          />
          {/* "Use detected" drops the manual override so the detected value is
              the effective one again. Enabled whenever an override exists, even
              with nothing detected: dropping a stale manual value is the point,
              and saying the detected size is unknown is more honest than
              leaving it looking in force (decision 005). */}
          <button
            type="button"
            disabled={!contextSize.hasOverride}
            onClick={() => set('contextSizeOverride', '')}
          >
            Use detected
          </button>
        </label>
        {contextSize.status && <p className="settings-hint">{contextSize.status}</p>}
        {contextSize.note && <p className="settings-hint">{contextSize.note}</p>}
        {contextSize.failure && <p className="settings-hint">{contextSize.failure}</p>}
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
