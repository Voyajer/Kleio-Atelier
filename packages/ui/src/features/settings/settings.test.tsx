// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { IDLE_TIMEOUT_MAX_SECONDS, IDLE_TIMEOUT_MIN_SECONDS } from '@kleio/protocol';

import { draftToConfig, SettingsForm, type Draft } from './SettingsForm.js';

/** A draft with every field present; tests override what they care about. */
function draft(overrides: Partial<Draft> = {}): Draft {
  return {
    baseUrl: 'http://localhost:8888/v1',
    model: '',
    temperature: '',
    contextSize: '',
    idleTimeoutSeconds: '',
    ...overrides,
  };
}

describe('draftToConfig', () => {
  it('drops blank fields so the server default applies', () => {
    const config = draftToConfig(draft({ model: 'qwen3', contextSize: '  ' }));

    expect('apiKey' in config.provider).toBe(false);
    expect(config.temperature).toBeUndefined();
    expect(config.contextSize).toBeUndefined();
    expect(config.model).toBe('qwen3');
  });

  it('keeps values that were typed', () => {
    const config = draftToConfig(
      draft({ model: 'qwen3', temperature: '0.7', contextSize: '8192' }),
    );

    expect('apiKey' in config.provider).toBe(false);
    expect(config.temperature).toBe(0.7);
    expect(config.contextSize).toBe(8192);
  });

  it('ignores a non-numeric temperature', () => {
    const config = draftToConfig(draft({ temperature: 'abc' }));
    expect(config.temperature).toBeUndefined();
  });

  it('always sends the provider id and type', () => {
    const config = draftToConfig(draft());
    expect(config.provider.id).toBe('unsloth');
    expect(config.provider.type).toBe('openai-compatible');
  });

  it('keeps an idle timeout inside the allowed bounds', () => {
    const config = draftToConfig(draft({ idleTimeoutSeconds: '45' }));
    expect(config.idleTimeoutSeconds).toBe(45);
  });

  it('drops an idle timeout that is blank, fractional or out of bounds', () => {
    // Zero or negative would mean "abort instantly"; above the maximum is not
    // a stall detector any more. All of these fall back to the default.
    expect(draftToConfig(draft({ idleTimeoutSeconds: '0' })).idleTimeoutSeconds).toBeUndefined();
    expect(draftToConfig(draft({ idleTimeoutSeconds: '-5' })).idleTimeoutSeconds).toBeUndefined();
    expect(draftToConfig(draft({ idleTimeoutSeconds: '1.5' })).idleTimeoutSeconds).toBeUndefined();
    expect(
      draftToConfig(draft({ idleTimeoutSeconds: String(IDLE_TIMEOUT_MAX_SECONDS + 1) }))
        .idleTimeoutSeconds,
    ).toBeUndefined();
    expect(
      draftToConfig(draft({ idleTimeoutSeconds: String(IDLE_TIMEOUT_MIN_SECONDS - 1) }))
        .idleTimeoutSeconds,
    ).toBeUndefined();
  });
});

describe('SettingsForm', () => {
  // Without this, renders pile up in one document and queries match twice.
  afterEach(cleanup);

  const baseProps = {
    config: undefined,
    models: ['qwen3', 'llama'],
    detectedContextSize: undefined,
    connectionState: undefined,
    contextSizeDetectionFailed: undefined,
    reachable: false,
    hasApiKey: false,
    warning: undefined,
    onSave: vi.fn(),
    onTest: vi.fn(),
    onRefreshModels: vi.fn(),
    onSetApiKey: vi.fn(),
    onClearApiKey: vi.fn(),
    onClose: vi.fn(),
  };

  it('shows the server state and the model list', () => {
    render(<SettingsForm {...baseProps} />);
    expect(screen.getByText('Server not reached yet')).toBeTruthy();
    expect(screen.getByRole('option', { name: 'qwen3' })).toBeTruthy();
  });

  it('saves a typed config without blank fields', () => {
    const onSave = vi.fn();
    render(<SettingsForm {...baseProps} onSave={onSave} />);

    fireEvent.change(screen.getByLabelText(/Base URL/i), {
      target: { value: 'http://localhost:9999/v1' },
    });
    fireEvent.change(screen.getByLabelText(/Model/i), { target: { value: 'llama' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSave).toHaveBeenCalledTimes(1);
    const saved = onSave.mock.calls[0]?.[0];
    expect(saved.provider.baseUrl).toBe('http://localhost:9999/v1');
    expect(saved.model).toBe('llama');
    expect('apiKey' in saved.provider).toBe(false);
  });

  it('refuses to save without a base URL', () => {
    const onSave = vi.fn();
    render(<SettingsForm {...baseProps} onSave={onSave} />);

    fireEvent.change(screen.getByLabelText(/Base URL/i), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText('Base URL is required.')).toBeTruthy();
  });

  /**
   * Stage 1.6 item 1. The old test only asserted that the callbacks FIRED, so
   * it passed while the button sent no config and the core re-probed the saved
   * settings. These assert what is SENT.
   */
  it('sends the DRAFT the form holds when Test connection is clicked', () => {
    const onTest = vi.fn();
    const onRefreshModels = vi.fn();
    render(
      <SettingsForm
        {...baseProps}
        onTest={onTest}
        onRefreshModels={onRefreshModels}
        config={{
          provider: {
            id: 'unsloth',
            name: 'Unsloth Studio',
            type: 'openai-compatible',
            baseUrl: 'http://saved:8888/v1',
          },
          model: 'saved-model',
        }}
      />,
    );

    // Type settings that differ from the saved ones. The model picker is a
    // <select> of models the probe listed, so it is set to one of THOSE.
    fireEvent.change(screen.getByLabelText(/Base URL/i), {
      target: { value: 'http://typed:9999/v1' },
    });
    fireEvent.change(screen.getByLabelText(/Model/i), { target: { value: 'qwen3' } });
    fireEvent.change(screen.getByLabelText(/Temperature/i), { target: { value: '0.7' } });
    fireEvent.change(screen.getByLabelText(/Idle timeout/i), { target: { value: '45' } });

    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh models' }));

    expect(onTest).toHaveBeenCalledOnce();
    const sent = onTest.mock.calls[0]?.[0];
    // THE regression: the draft, not the saved config.
    expect(sent.provider.baseUrl).toBe('http://typed:9999/v1');
    expect(sent.model).toBe('qwen3');
    expect(sent.temperature).toBe(0.7);
    expect(sent.idleTimeoutSeconds).toBe(45);
    // And no key rides the config (decision 001).
    expect('apiKey' in sent.provider).toBe(false);

    expect(onRefreshModels).toHaveBeenCalledOnce();
  });

  it('passes a typed API key for the probe only, then clears the field', () => {
    const onTest = vi.fn();
    render(<SettingsForm {...baseProps} onTest={onTest} hasApiKey={false} />);

    fireEvent.change(screen.getByLabelText(/API key/i), { target: { value: 'sk-typed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));

    expect(onTest).toHaveBeenCalledOnce();
    expect(onTest.mock.calls[0]?.[1]).toBe('sk-typed');
    // The field empties itself, exactly as "Set key" does — a key is not left
    // sitting in the form after a test.
    expect((screen.getByLabelText(/API key/i) as HTMLInputElement).value).toBe('');
  });

  it('sends no key when the field is blank', () => {
    const onTest = vi.fn();
    render(<SettingsForm {...baseProps} onTest={onTest} hasApiKey={true} />);

    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));

    // Undefined means "probe with whatever is stored"; nothing is persisted.
    expect(onTest.mock.calls[0]?.[1]).toBeUndefined();
  });

  it('refuses to test without a base URL', () => {
    const onTest = vi.fn();
    render(<SettingsForm {...baseProps} onTest={onTest} />);

    fireEvent.change(screen.getByLabelText(/Base URL/i), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));

    expect(onTest).not.toHaveBeenCalled();
    expect(screen.getByText('Base URL is required.')).toBeTruthy();
  });

  it('reports what the draft probe found: reachable, models, context size', () => {
    // The existing probe / probe-ok / probe-bad presentation and the
    // connection-state fields carry all of it; nothing parallel is invented.
    render(
      <SettingsForm
        {...baseProps}
        reachable={true}
        connectionState={{ reachable: true, models: ['a', 'b', 'c'], detectedContextSize: 8192 }}
        detectedContextSize={8192}
        contextSizeDetectionFailed={false}
      />,
    );

    expect(screen.getByText('Server reachable')).toBeTruthy();
    expect(document.querySelector('.probe')?.className).toContain('probe-ok');
    expect(screen.getByText('The server listed 3 models.')).toBeTruthy();
  });

  it("says 'couldn't detect' when the draft probe found no context size", () => {
    render(
      <SettingsForm
        {...baseProps}
        reachable={true}
        connectionState={{ reachable: true, models: [], contextSizeDetectionFailed: true }}
        detectedContextSize={undefined}
        contextSizeDetectionFailed={true}
      />,
    );

    expect(screen.getByText('Server reachable')).toBeTruthy();
    expect(screen.getByText("Couldn't detect the context size. Enter it manually.")).toBeTruthy();
    expect(screen.getByText('The server listed 0 models.')).toBeTruthy();
  });

  it('tells a probe of the draft apart from a timeout on a busy server', () => {
    render(
      <SettingsForm
        {...baseProps}
        reachable={false}
        connectionState={{
          reachable: false,
          models: [],
          probeTimedOut: true,
          contextSizeDetectionFailed: true,
        }}
      />,
    );

    expect(screen.getByText('Server is still processing a request')).toBeTruthy();
    expect(document.querySelector('.probe')?.className).toContain('probe-bad');
  });

  it('fills in a detected context size the user has not typed', () => {
    render(<SettingsForm {...baseProps} detectedContextSize={4096} />);
    const field = screen.getByLabelText(/Context size/i) as HTMLInputElement;
    expect(field.value).toBe('4096');
  });

  it('says detection failed and manual entry is needed when the probe found no size', () => {
    // The regression this guards: a failed probe used to show an empty field
    // with no explanation. The message must not imply the field is broken —
    // manual entry stays the normal path (DESIGN.md section 4).
    render(<SettingsForm {...baseProps} contextSizeDetectionFailed={true} />);
    expect(screen.getByText("Couldn't detect the context size. Enter it manually.")).toBeTruthy();

    // The field is still there and still editable.
    const field = screen.getByLabelText(/Context size/i) as HTMLInputElement;
    expect(field.value).toBe('');
    fireEvent.change(field, { target: { value: '4096' } });
    expect(field.value).toBe('4096');
  });

  it('does not show the failure message when a size was detected', () => {
    render(
      <SettingsForm {...baseProps} detectedContextSize={4096} contextSizeDetectionFailed={true} />,
    );
    expect(screen.queryByText("Couldn't detect the context size. Enter it manually.")).toBeNull();
  });

  it('does not overwrite a context size the user typed', () => {
    render(
      <SettingsForm
        {...baseProps}
        config={{
          provider: {
            id: 'unsloth',
            name: 'Unsloth',
            type: 'openai-compatible',
            baseUrl: 'http://x/v1',
          },
          model: 'm',
          contextSize: 2048,
        }}
        detectedContextSize={4096}
      />,
    );
    const field = screen.getByLabelText(/Context size/i) as HTMLInputElement;
    expect(field.value).toBe('2048');
  });

  it('edits the idle timeout and shows its bounds', () => {
    const onSave = vi.fn();
    render(<SettingsForm {...baseProps} onSave={onSave} />);

    const field = screen.getByLabelText(/Idle timeout/i) as HTMLInputElement;
    fireEvent.change(field, { target: { value: '60' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    const saved = onSave.mock.calls[0]?.[0] as { idleTimeoutSeconds?: number } | undefined;
    expect(saved?.idleTimeoutSeconds).toBe(60);
    // The hint tells the user what the default and the bounds are.
    expect(
      screen.getByText(new RegExp(`${IDLE_TIMEOUT_MIN_SECONDS} and ${IDLE_TIMEOUT_MAX_SECONDS}`)),
    ).toBeTruthy();
  });

  it('renders the form card inside a single overlay wrapper', () => {
    // Structural regression for the settings CSS bug: styles.css positions
    // .settings-overlay as the full-screen backdrop and styles .settings-form
    // as ONE card. Without the wrapper the overlay rules used to make every
    // child a separate card. jsdom cannot check pixels, so assert the DOM
    // structure the CSS depends on.
    render(<SettingsForm {...baseProps} />);

    const form = document.querySelector('.settings-form');
    expect(form).not.toBeNull();

    const overlay = form?.parentElement;
    expect(overlay?.classList.contains('settings-overlay')).toBe(true);
    // Exactly one overlay wraps the form.
    expect(document.querySelectorAll('.settings-overlay')).toHaveLength(1);

    // The header, fields and actions are direct children of the form card,
    // not each wrapped in their own card-like element.
    const childClasses = Array.from(form?.children ?? []).map((child) => child.className);
    expect(childClasses).toContain('');
    expect(form?.querySelector('header')).not.toBeNull();
    expect(form?.querySelectorAll('label').length).toBeGreaterThan(0);
    expect(form?.querySelector('footer')).not.toBeNull();
  });

  it('shows "No key set." when no key is stored and never a key value', () => {
    render(<SettingsForm {...baseProps} hasApiKey={false} />);
    expect(screen.getByText('No key set.')).toBeTruthy();
    // The Clear key button only appears when a key is stored.
    expect(screen.queryByRole('button', { name: 'Clear key' })).toBeNull();
  });

  it('shows "Key set in the system keyring." and the Clear key button when a key is stored', () => {
    render(<SettingsForm {...baseProps} hasApiKey={true} />);
    expect(screen.getByText('Key set in the system keyring.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Clear key' })).toBeTruthy();
  });

  it('an empty field never sends a key; only a typed value does', () => {
    const onSetApiKey = vi.fn();
    render(<SettingsForm {...baseProps} onSetApiKey={onSetApiKey} />);

    // Leave the field empty and click Set key: nothing is sent (the button is
    // disabled, and even a direct click would be a no-op).
    const setButton = screen.getByRole('button', { name: 'Set key' });
    expect((setButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(setButton);
    expect(onSetApiKey).not.toHaveBeenCalled();

    // Type a value: now it is sent, and the field is cleared afterwards.
    fireEvent.change(screen.getByLabelText(/API key/i), { target: { value: 'sk-typed' } });
    expect((setButton as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(setButton);
    expect(onSetApiKey).toHaveBeenCalledOnce();
    expect(onSetApiKey).toHaveBeenCalledWith('sk-typed');
    expect((screen.getByLabelText(/API key/i) as HTMLInputElement).value).toBe('');
  });

  it('Clear key calls onClearApiKey, distinct from the empty-field rule', () => {
    const onClearApiKey = vi.fn();
    render(<SettingsForm {...baseProps} hasApiKey={true} onClearApiKey={onClearApiKey} />);

    fireEvent.click(screen.getByRole('button', { name: 'Clear key' }));
    expect(onClearApiKey).toHaveBeenCalledOnce();
  });

  it('shows the plain-text-storage warning when the backend is not a keyring', () => {
    render(
      <SettingsForm
        {...baseProps}
        warning='Warning: the storage backend is "basic_text", not a real keyring. The key is stored in plain text on disk.'
      />,
    );
    expect(screen.getByText(/not a real keyring.*plain text on disk/i)).toBeTruthy();
  });
});
