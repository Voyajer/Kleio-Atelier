// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  APPROVAL_TIMEOUT_MAX_SECONDS,
  APPROVAL_TIMEOUT_MIN_SECONDS,
  IDLE_TIMEOUT_MAX_SECONDS,
  IDLE_TIMEOUT_MIN_SECONDS,
  type ConnectionConfig,
} from '@kleio/protocol';

import type { RuleUi } from '../../state/chat-store.js';
import {
  contextSizePresentation,
  draftToConfig,
  parseContextSizeOverride,
  SettingsForm,
  type Draft,
} from './SettingsForm.js';

/** A draft with every field present; tests override what they care about. */
function draft(overrides: Partial<Draft> = {}): Draft {
  return {
    baseUrl: 'http://localhost:8888/v1',
    model: '',
    temperature: '',
    contextSizeOverride: '',
    idleTimeoutSeconds: '',
    approvalTimeoutSeconds: '',
    utilityBaseUrl: '',
    utilityModel: '',
    ...overrides,
  };
}

describe('draftToConfig', () => {
  it('drops blank fields so the server default applies', () => {
    const config = draftToConfig(draft({ model: 'qwen3', contextSizeOverride: '  ' }));

    expect('apiKey' in config.provider).toBe(false);
    expect(config.temperature).toBeUndefined();
    expect(config.contextSizeOverride).toBeUndefined();
    expect(config.model).toBe('qwen3');
  });

  it('keeps values that were typed', () => {
    const config = draftToConfig(
      draft({ model: 'qwen3', temperature: '0.7', contextSizeOverride: '8192' }),
    );

    expect('apiKey' in config.provider).toBe(false);
    expect(config.temperature).toBe(0.7);
    expect(config.contextSizeOverride).toBe(8192);
  });

  /**
   * Stage 1.6 item 2. A blank field means "use the detected size", which is the
   * ABSENCE of an override — not a zero, and not a value invented from a probe.
   */
  it('treats a blank or unusable context-size field as no override at all', () => {
    for (const blank of ['', '   ', 'abc', '0', '-5', '1.5']) {
      expect(
        draftToConfig(draft({ contextSizeOverride: blank })).contextSizeOverride,
      ).toBeUndefined();
    }
  });

  it('never puts a detected size into the config on the user behalf', () => {
    // The caller passes the DETECTED value as a prop, never through the draft,
    // so a config built from a blank draft has no size at all.
    const config = draftToConfig(draft({ contextSizeOverride: '' }));
    expect('contextSizeOverride' in config).toBe(false);
    expect('detectedContextSize' in config).toBe(false);
  });

  it('ignores a non-numeric temperature', () => {
    const config = draftToConfig(draft({ temperature: 'abc' }));
    expect(config.temperature).toBeUndefined();
  });

  it('parseContextSizeOverride reads a typed field or nothing at all', () => {
    expect(parseContextSizeOverride('8192')).toBe(8192);
    expect(parseContextSizeOverride(' 8192 ')).toBe(8192);
    // Blank is "use the detected size" — the ABSENCE of an override.
    expect(parseContextSizeOverride('')).toBeUndefined();
    expect(parseContextSizeOverride('  ')).toBeUndefined();
    // Unusable input is dropped rather than sent as something the core rejects.
    expect(parseContextSizeOverride('abc')).toBeUndefined();
    expect(parseContextSizeOverride('0')).toBeUndefined();
    expect(parseContextSizeOverride('-1')).toBeUndefined();
    expect(parseContextSizeOverride('1.5')).toBeUndefined();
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

  /**
   * Stage 2a gap 4: the approval deadline is adjustable (DESIGN.md section 7),
   * so the form has to carry it. The bounds are the protocol's, and the floor is
   * the safety-relevant one: a value below it is dropped rather than sent, so a
   * typo cannot install a deadline nobody can read.
   */
  it('keeps an approval deadline inside the allowed bounds', () => {
    const config = draftToConfig(draft({ approvalTimeoutSeconds: '90' }));
    expect(config.approvalTimeoutSeconds).toBe(90);
  });

  it('drops an approval deadline that is blank, fractional or out of bounds', () => {
    expect(
      draftToConfig(draft({ approvalTimeoutSeconds: '' })).approvalTimeoutSeconds,
    ).toBeUndefined();
    expect(
      draftToConfig(draft({ approvalTimeoutSeconds: '0' })).approvalTimeoutSeconds,
    ).toBeUndefined();
    expect(
      draftToConfig(draft({ approvalTimeoutSeconds: '-5' })).approvalTimeoutSeconds,
    ).toBeUndefined();
    expect(
      draftToConfig(draft({ approvalTimeoutSeconds: '1.5' })).approvalTimeoutSeconds,
    ).toBeUndefined();
    expect(
      draftToConfig(draft({ approvalTimeoutSeconds: String(APPROVAL_TIMEOUT_MAX_SECONDS + 1) }))
        .approvalTimeoutSeconds,
    ).toBeUndefined();
    // Below the 30 s floor: dropped, not clamped and not sent.
    expect(
      draftToConfig(draft({ approvalTimeoutSeconds: String(APPROVAL_TIMEOUT_MIN_SECONDS - 1) }))
        .approvalTimeoutSeconds,
    ).toBeUndefined();
  });
});

describe('utility model (stage 3a item 6, decision 035)', () => {
  it('a blank utility model is dropped: background calls use the chat own model', () => {
    const config = draftToConfig(draft({ model: 'qwen3' }));
    expect(config.utilityModel).toBeUndefined();
  });

  it('a blank model id is dropped even when a base URL is set (it is the absence of one)', () => {
    const config = draftToConfig(draft({ model: 'qwen3', utilityBaseUrl: 'http://u/v1' }));
    expect(config.utilityModel).toBeUndefined();
  });

  it('a blank base URL is dropped even when a model id is set', () => {
    const config = draftToConfig(draft({ model: 'qwen3', utilityModel: 'utility-model' }));
    expect(config.utilityModel).toBeUndefined();
  });

  it('a typed utility model is carried as provider + model', () => {
    const config = draftToConfig(
      draft({ model: 'qwen3', utilityBaseUrl: ' http://u/v1 ', utilityModel: ' utility-model ' }),
    );
    expect(config.utilityModel?.model).toBe('utility-model');
    expect(config.utilityModel?.provider.baseUrl).toBe('http://u/v1');
    expect(config.utilityModel?.provider.type).toBe('openai-compatible');
  });
});

/**
 * The wording beside the context-size field, tested without a DOM so the four
 * cases that must stay distinct are each pinned: detected, manual, manual with
 * nothing detected, and detection failed with nothing to fall back on.
 */
describe('contextSizePresentation', () => {
  it('says "Detected: N" when there is a detection and no override', () => {
    const view = contextSizePresentation({
      typed: undefined,
      detected: 8192,
      detectionFailed: false,
    });
    expect(view.status).toBe('Detected: 8192');
    expect(view.hasOverride).toBe(false);
    expect(view.note).toBeUndefined();
    expect(view.failure).toBeUndefined();
  });

  it('says "Using N (manual)" when an override is in effect', () => {
    const view = contextSizePresentation({ typed: 16384, detected: 8192, detectionFailed: false });
    expect(view.status).toBe('Using 16384 (manual)');
    expect(view.hasOverride).toBe(true);
    // The detection is not hidden, it is just not in force.
    expect(view.note).toBeUndefined();
  });

  it('explains itself when an override is in force and nothing was detected', () => {
    const view = contextSizePresentation({
      typed: 16384,
      detected: undefined,
      detectionFailed: true,
    });
    expect(view.status).toBe('Using 16384 (manual)');
    expect(view.note).toContain("Couldn't detect the context size");
    // The plain failure line is suppressed: the manual value IS being used.
    expect(view.failure).toBeUndefined();
  });

  it('keeps the failure line when nothing was detected and nothing is masking it', () => {
    const view = contextSizePresentation({
      typed: undefined,
      detected: undefined,
      detectionFailed: true,
    });
    expect(view.status).toBeUndefined();
    expect(view.failure).toBe("Couldn't detect the context size. Enter it manually.");
    expect(view.hasOverride).toBe(false);
  });

  it('stays silent when there has simply been no probe yet', () => {
    // "No probe yet" is NOT "detection failed": the two must not look alike.
    const view = contextSizePresentation({
      typed: undefined,
      detected: undefined,
      detectionFailed: false,
    });
    expect(view.status).toBeUndefined();
    expect(view.failure).toBeUndefined();
    expect(view.placeholder).toBe('not detected, type it');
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
    // Pre-Part-2a fix: the four honest probe states replace the boolean.
    probeStatus: 'unchecked' as const,
    hasApiKey: false,
    warning: undefined,
    onSave: vi.fn(),
    onTest: vi.fn(),
    onRefreshModels: vi.fn(),
    onSetApiKey: vi.fn(),
    onClearApiKey: vi.fn(),
    // Stage 2d fix item 2: the rules list the store holds (empty = no rules yet).
    rules: [] as RuleUi[],
    onClose: vi.fn(),
  };

  it('says the connection was not checked when no probe has run', () => {
    render(<SettingsForm {...baseProps} />);
    expect(screen.getByText('Connection not checked yet')).toBeTruthy();
    expect(screen.getByRole('option', { name: 'qwen3' })).toBeTruthy();
  });

  it('never says "not reached yet" for an unchecked connection', () => {
    render(<SettingsForm {...baseProps} />);
    expect(screen.queryByText('Server not reached yet')).toBeNull();
  });

  it('says checking while a probe is in flight', () => {
    render(<SettingsForm {...baseProps} probeStatus="checking" />);
    expect(screen.getByText('Checking…')).toBeTruthy();
  });

  it('says reachable when the last probe reached the server', () => {
    render(<SettingsForm {...baseProps} probeStatus="reachable" />);
    expect(screen.getByText('Server reachable')).toBeTruthy();
  });

  it('says unreachable with the reason when the last probe failed', () => {
    render(
      <SettingsForm
        {...baseProps}
        probeStatus="unreachable"
        connectionState={{ reachable: false, models: [], error: 'connection refused' }}
      />,
    );
    expect(screen.getByText('Server not reached: connection refused')).toBeTruthy();
  });

  it('distinguishes a timed-out probe from a refused one', () => {
    render(
      <SettingsForm
        {...baseProps}
        probeStatus="unreachable"
        connectionState={{ reachable: false, models: [], probeTimedOut: true }}
      />,
    );
    expect(screen.getByText('Server is still processing a request')).toBeTruthy();
  });

  it('keeps the saved model selected when the server list does not contain it', () => {
    render(
      <SettingsForm
        {...baseProps}
        probeStatus="reachable"
        config={{
          provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
          model: 'mysterio',
        }}
        models={['qwen3', 'llama']}
      />,
    );
    const select = screen.getByTestId('model-select') as HTMLSelectElement;
    expect(select.value).toBe('mysterio');
    expect(
      screen.getByRole('option', { name: "mysterio (not in the server's list)" }),
    ).toBeTruthy();
  });

  it('keeps the saved model selected when the server list is empty', () => {
    render(
      <SettingsForm
        {...baseProps}
        probeStatus="unreachable"
        config={{
          provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
          model: 'saved-model',
        }}
        models={[]}
      />,
    );
    const select = screen.getByTestId('model-select') as HTMLSelectElement;
    expect(select.value).toBe('saved-model');
    expect(
      screen.getByRole('option', { name: "saved-model (not in the server's list)" }),
    ).toBeTruthy();
  });

  it('does not duplicate the saved model when the list does contain it', () => {
    render(
      <SettingsForm
        {...baseProps}
        probeStatus="reachable"
        config={{
          provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
          model: 'qwen3',
        }}
        models={['qwen3', 'llama']}
      />,
    );
    const select = screen.getByTestId('model-select') as HTMLSelectElement;
    expect(select.value).toBe('qwen3');
    expect(screen.queryByText("qwen3 (not in the server's list)")).toBeNull();
  });

  it('probes the saved connection when the form opens', () => {
    const onProbeSaved = vi.fn();
    render(<SettingsForm {...baseProps} onProbeSaved={onProbeSaved} />);
    expect(onProbeSaved).toHaveBeenCalledTimes(1);
  });

  it('saves a typed config without blank fields', () => {
    const onSave = vi.fn();
    render(<SettingsForm {...baseProps} onSave={onSave} />);

    fireEvent.change(screen.getByTestId('base-url'), {
      target: { value: 'http://localhost:9999/v1' },
    });
    fireEvent.change(screen.getByTestId('model-select'), { target: { value: 'llama' } });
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

    fireEvent.change(screen.getByTestId('base-url'), { target: { value: '   ' } });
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
    fireEvent.change(screen.getByTestId('base-url'), {
      target: { value: 'http://typed:9999/v1' },
    });
    fireEvent.change(screen.getByTestId('model-select'), { target: { value: 'qwen3' } });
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

    fireEvent.change(screen.getByTestId('base-url'), { target: { value: '   ' } });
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
        probeStatus="reachable"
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
        probeStatus="reachable"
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
        probeStatus="unreachable"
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

  /**
   * Stage 1.6 item 2. The old behaviour filled the FIELD from the probe when it
   * was empty, which made a detection indistinguishable from a typed value: a
   * stale 16384 loaded from disk counted as typed and beat the real server for
   * ever. The field now holds only what the user typed; the detection is shown
   * beside it and labelled as a detection.
   */
  it('shows a detected size as "Detected: N" and never writes it into the field', () => {
    render(<SettingsForm {...baseProps} detectedContextSize={4096} />);
    const field = screen.getByLabelText(/Context size/i) as HTMLInputElement;
    expect(field.value).toBe('');
    expect(screen.getByText('Detected: 4096')).toBeTruthy();
  });

  /** The saved config carries the override, so the form starts from it. */
  const SAVED_WITH_OVERRIDE = {
    provider: {
      id: 'unsloth',
      name: 'Unsloth',
      type: 'openai-compatible',
      baseUrl: 'http://x/v1',
    },
    model: 'm',
    contextSizeOverride: 8192,
  } as const;

  it('labels a typed size as manual and shows it winning over the detection', () => {
    render(<SettingsForm {...baseProps} config={SAVED_WITH_OVERRIDE} detectedContextSize={4096} />);
    expect(screen.getByText('Using 8192 (manual)')).toBeTruthy();
    expect(screen.queryByText('Detected: 4096')).toBeNull();
  });

  /**
   * The end-to-end shape of the original bug at the unit level: a form opened
   * with a saved 8192 (an override) while the server reports 4096. "Use
   * detected" must hand the effective value back to the server without the user
   * having to find and clear the field, and the saved config must then carry no
   * override at all.
   */
  it('hands the size back to the server when "Use detected" is clicked', () => {
    const onSave = vi.fn();
    render(
      <SettingsForm
        {...baseProps}
        onSave={onSave}
        detectedContextSize={4096}
        config={{
          provider: {
            id: 'unsloth',
            name: 'Unsloth',
            type: 'openai-compatible',
            baseUrl: 'http://x/v1',
          },
          model: 'm',
          contextSizeOverride: 8192,
        }}
      />,
    );

    // Before: the stale manual value is in force and labelled as such.
    expect(screen.getByText('Using 8192 (manual)')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Use detected' }));

    // After: the detected value is the effective one, and the field is empty.
    expect(screen.getByText('Detected: 4096')).toBeTruthy();
    expect((screen.getByLabelText(/Context size/i) as HTMLInputElement).value).toBe('');

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const saved = onSave.mock.calls[0]?.[0] as
      | { contextSizeOverride?: number; detectedContextSize?: number }
      | undefined;
    // No override invented, and no detection written into the saved config.
    expect(saved?.contextSizeOverride).toBeUndefined();
    expect(saved?.detectedContextSize).toBeUndefined();
  });

  /** The e2e fake server's number, saved as a manual override before item 2. */
  const SAVED_WITH_STALE_OVERRIDE = {
    provider: {
      id: 'unsloth',
      name: 'Unsloth',
      type: 'openai-compatible',
      baseUrl: 'http://x/v1',
    },
    model: 'm',
    contextSizeOverride: 16384,
  } as const;

  it('keeps "Use detected" available when nothing was detected, so a stale value can still be dropped', () => {
    render(
      <SettingsForm
        {...baseProps}
        detectedContextSize={undefined}
        contextSizeDetectionFailed={true}
        config={SAVED_WITH_STALE_OVERRIDE}
      />,
    );

    expect(screen.getByText('Using 16384 (manual)')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Use detected' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Use detected' }));
    // The override is gone, so the failure message returns instead of implying
    // the manual number is still in force.
    expect(screen.getByText("Couldn't detect the context size. Enter it manually.")).toBeTruthy();
    expect(screen.queryByText('Using 16384 (manual)')).toBeNull();
  });

  it('disables "Use detected" when there is no override to clear', () => {
    render(<SettingsForm {...baseProps} detectedContextSize={4096} />);
    const button = screen.getByRole('button', { name: 'Use detected' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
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
          contextSizeOverride: 2048,
        }}
        detectedContextSize={4096}
      />,
    );
    const field = screen.getByLabelText(/Context size/i) as HTMLInputElement;
    expect(field.value).toBe('2048');
    // And the field is still labelled as the manual value it is.
    expect(screen.getByText('Using 2048 (manual)')).toBeTruthy();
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

  /**
   * Stage 2a gap 4: DESIGN.md section 7 makes the approval default adjustable
   * (one hour since stage 2g item 10), so the form has to carry the value
   * through Save. The hint states the bounds AND the safety property — expiry
   * defers, it never approves.
   */
  it('edits the approval deadline and shows its bounds', () => {
    const onSave = vi.fn();
    render(<SettingsForm {...baseProps} onSave={onSave} />);

    const field = screen.getByLabelText(/Approval deadline/i) as HTMLInputElement;
    fireEvent.change(field, { target: { value: '90' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    const saved = onSave.mock.calls[0]?.[0] as { approvalTimeoutSeconds?: number } | undefined;
    expect(saved?.approvalTimeoutSeconds).toBe(90);
    // The hint tells the user the default and the bounds.
    expect(
      screen.getByText(
        new RegExp(`${APPROVAL_TIMEOUT_MIN_SECONDS} and ${APPROVAL_TIMEOUT_MAX_SECONDS}`),
      ),
    ).toBeTruthy();
    // And it says what expiry does, so the field is not read as an approval.
    expect(screen.getByText(/Expiry never approves and never denies anything/)).toBeTruthy();
  });

  /**
   * The saved value comes back into the field, which is what makes the setting
   * editable rather than write-once.
   */
  it('shows a saved approval deadline in the field', () => {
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
          approvalTimeoutSeconds: 120,
        }}
      />,
    );
    const field = screen.getByLabelText(/Approval deadline/i) as HTMLInputElement;
    expect(field.value).toBe('120');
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

    // The header, the fields and the actions are direct children of the form
    // card, not each wrapped in their own card-like element. The fields are now
    // inside one scrolling container (stage 1.6 item 4) rather than loose
    // children of the card, which is what lets the card itself stay put.
    const childClasses = Array.from(form?.children ?? []).map((child) => child.className);
    expect(childClasses).toContain('settings-form-fields');
    expect(form?.querySelector('header')).not.toBeNull();
    expect(form?.querySelectorAll('label').length).toBeGreaterThan(0);
    expect(form?.querySelector('footer')).not.toBeNull();
  });

  /**
   * Stage 1.6 item 4. The card is a flex column of THREE boxes — a fixed
   * header, a scrolling middle, a fixed footer — and the footer is a SIBLING of
   * the scrolling box, not a child of it.
   *
   * This is the DOM half of the sticky-footer fix. The stylesheet half is
   * checked in `apps/desktop/src/renderer/settings-layout.test.ts`, which reads
   * the real CSS; jsdom has no layout engine, so it cannot say where a box ends
   * up on screen. What it can say is that the arrangement the CSS depends on is
   * the one the component renders: if the footer were put back inside the
   * scrolling container, or the fields container removed, this fails.
   */
  it('puts the fields in a scrolling container with the footer as a distinct sibling', () => {
    render(<SettingsForm {...baseProps} />);

    const form = document.querySelector('.settings-form');
    const fields = form?.querySelector('.settings-form-fields');
    const footer = form?.querySelector('footer');
    expect(fields).not.toBeNull();
    expect(footer).not.toBeNull();

    // Both are direct children of the card, so they are adjacent flex items:
    // the fields end where the footer begins and neither can cover the other.
    expect(fields?.parentElement).toBe(form);
    expect(footer?.parentElement).toBe(form);
    expect(fields?.nextElementSibling).toBe(footer);

    // The footer is NOT inside the scrolling container — that is the whole fix.
    // A footer inside it scrolls away with the fields and lands below the fold.
    expect(footer?.closest('.settings-form-fields')).toBeNull();

    // The header is fixed too, so only the middle moves.
    expect(form?.querySelector('header')?.parentElement).toBe(form);
    expect(form?.querySelector('header')?.closest('.settings-form-fields')).toBeNull();

    // Every field is inside the scrolling box, so the box is what scrolls and
    // nothing is left behind outside it.
    const labels = Array.from(form?.querySelectorAll('label') ?? []);
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) {
      expect(label.closest('.settings-form-fields')).toBe(fields);
    }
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

/**
 * Stage 1.6 item 3: the form shows the address that actually answered, and
 * saves it — but only when the user presses Save.
 *
 * The resolution happens in the core (the UI may not fetch, DESIGN.md §3), so
 * these tests drive the form with a `connectionState` that already carries
 * `resolvedBaseUrl`, exactly as the core's probe result would.
 */
describe('base URL resolution presentation (item 3)', () => {
  afterEach(cleanup);

  const baseProps = {
    config: undefined,
    models: ['qwen3'],
    detectedContextSize: undefined,
    connectionState: undefined,
    contextSizeDetectionFailed: undefined,
    // Pre-Part-2a fix: the four honest probe states replace the boolean.
    probeStatus: 'unchecked' as const,
    hasApiKey: false,
    warning: undefined,
    onSave: vi.fn(),
    onTest: vi.fn(),
    onRefreshModels: vi.fn(),
    onSetApiKey: vi.fn(),
    onClearApiKey: vi.fn(),
    // Stage 2d fix item 2: the rules list the store holds (empty = no rules yet).
    rules: [] as RuleUi[],
    onClose: vi.fn(),
  };

  /** A connection state as the core's probe would report it. */
  function stateWith(resolvedBaseUrl?: string) {
    return {
      reachable: true,
      models: ['qwen3'],
      detectedContextSize: 4096,
      ...(resolvedBaseUrl === undefined ? {} : { resolvedBaseUrl }),
    };
  }

  /** A saved config with the given base URL, typed as the protocol requires. */
  function configWith(baseUrl: string): ConnectionConfig {
    return {
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl,
      },
      model: 'qwen3',
    };
  }

  /**
   * Render the form as the app renders it and deliver one probe result.
   *
   * `onTest` is wired to a callback that supplies the core's answer, which is
   * what the real app does through the store: the button stamps the address the
   * probe is about, and the result arrives as a new `connectionState` prop.
   */
  function renderProbed(
    baseUrl: string,
    resolvedBaseUrl?: string,
    onSave: (config: ConnectionConfig) => void = vi.fn(),
  ) {
    const config = configWith(baseUrl);
    const view = render(
      <SettingsForm
        {...baseProps}
        probeStatus="unchecked"
        onSave={onSave}
        onTest={vi.fn()}
        config={config}
      />,
    );
    // Press Test: that is what stamps which address the result belongs to.
    // Without it the form has no reason to show a resolution.
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    // The core's answer then arrives as a new connectionState prop.
    view.rerender(
      <SettingsForm
        {...baseProps}
        probeStatus="reachable"
        onSave={onSave}
        config={config}
        connectionState={stateWith(resolvedBaseUrl)}
      />,
    );
    return view;
  }

  it('says "Using <url>" when the probe resolved a different address', () => {
    // The typed address is the root; the probe answered at /v1.
    renderProbed('http://localhost:8888', 'http://localhost:8888/v1');
    expect(screen.getByText('Using http://localhost:8888/v1')).toBeTruthy();
  });

  it('shows the fixed example line under the Base URL field', () => {
    render(<SettingsForm {...baseProps} />);
    expect(screen.getByText('Example: http://localhost:8888/v1')).toBeTruthy();
  });

  it('says nothing about a resolved address when none was needed', () => {
    // The common case: the address the user typed is the one in use, so the
    // form must not claim a resolution that did not happen. The core omits
    // `resolvedBaseUrl` in that case, and so does this line.
    renderProbed('http://localhost:8888/v1');
    expect(screen.queryByText(/^Using /)).toBeNull();
  });

  it('adopts the resolved address into the field so Save sends what worked', () => {
    const onSave = vi.fn();
    const config = configWith('http://localhost:8888');
    const { rerender } = render(
      <SettingsForm {...baseProps} probeStatus="unchecked" onSave={onSave} config={config} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    // The core's answer arrives as a new connectionState prop, exactly as the
    // store delivers it.
    rerender(
      <SettingsForm
        {...baseProps}
        probeStatus="reachable"
        onSave={onSave}
        config={config}
        connectionState={stateWith('http://localhost:8888/v1')}
      />,
    );

    // The field now holds the address that answered…
    expect((screen.getByTestId('base-url') as HTMLInputElement).value).toBe(
      'http://localhost:8888/v1',
    );
    expect(screen.getByText('Using http://localhost:8888/v1')).toBeTruthy();

    // …and Save sends exactly that. Nothing was saved by the test itself:
    // requirement 2 is "the settings the user saves reflect the address that
    // answered", so the write happens on Save and not before.
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave.mock.calls[0]?.[0].provider.baseUrl).toBe('http://localhost:8888/v1');
  });

  it('does not adopt a resolution for an address the user has since edited', () => {
    // A stale resolution must never overwrite what is typed now: the field is
    // corrected only while it still holds the address the probe was sent.
    const config = configWith('http://localhost:8888');
    render(<SettingsForm {...baseProps} probeStatus="unchecked" config={config} />);
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));

    fireEvent.change(screen.getByTestId('base-url'), {
      target: { value: 'http://elsewhere:1234/v1' },
    });

    expect((screen.getByTestId('base-url') as HTMLInputElement).value).toBe(
      'http://elsewhere:1234/v1',
    );
    // The "Using" line described the old address; it is gone with it.
    expect(screen.queryByText('Using http://localhost:8888/v1')).toBeNull();
  });

  it('never puts a detected context size into what is saved', () => {
    // Decision 005's rule, re-checked here because this item touches the same
    // form: adopting an ADDRESS must not smuggle a DETECTED value along with it.
    const onSave = vi.fn();
    renderProbed('http://localhost:8888', 'http://localhost:8888/v1');
    // (renderProbed renders its own copy; re-render with the spy instead.)
    cleanup();
    render(
      <SettingsForm
        {...baseProps}
        probeStatus="reachable"
        onSave={onSave}
        detectedContextSize={4096}
        config={configWith('http://localhost:8888')}
        connectionState={stateWith('http://localhost:8888/v1')}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    const saved = onSave.mock.calls[0]?.[0];
    expect(saved.contextSizeOverride).toBeUndefined();
    expect(saved.provider.baseUrl).toBe('http://localhost:8888');
  });
});

/**
 * Stage 2d fix item 2: the Rules management section in Settings.
 *
 * The section lists every stored rule with its tool, words and Always/Never,
 * warns about broad prefixes, and edits/deletes through props that App wires to
 * the store's `editRule`/`deleteRule` (which send the edit-rule/delete-rule
 * commands — the persistence path). Empty means "no rules yet": the honest
 * empty state, never an error.
 */
describe('Rules section (stage 2d fix item 2)', () => {
  afterEach(cleanup);

  const baseProps = {
    config: undefined,
    models: ['qwen3', 'llama'],
    detectedContextSize: undefined,
    connectionState: undefined,
    contextSizeDetectionFailed: undefined,
    probeStatus: 'unchecked' as const,
    hasApiKey: false,
    warning: undefined,
    onSave: vi.fn(),
    onTest: vi.fn(),
    onRefreshModels: vi.fn(),
    onSetApiKey: vi.fn(),
    onClearApiKey: vi.fn(),
    rules: [] as RuleUi[],
    onClose: vi.fn(),
  };

  it('shows the utility model section with its fallback notice', () => {
    render(<SettingsForm {...baseProps} />);
    expect(screen.getByTestId('utility-model-section')).toBeTruthy();
    // The notice says what happens when the field is left blank: the main model.
    expect(screen.getByText(/use the chat's own model/i)).toBeTruthy();
  });

  it('the utility model fields carry a saved utility model', () => {
    render(
      <SettingsForm
        {...baseProps}
        config={{
          provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
          model: 'qwen3',
          utilityModel: {
            provider: {
              id: 'u',
              name: 'u',
              type: 'openai-compatible',
              baseUrl: 'http://utility/v1',
            },
            model: 'utility-model',
          },
        }}
      />,
    );
    const url = screen.getByTestId('utility-base-url') as HTMLInputElement;
    const model = screen.getByTestId('utility-model') as HTMLInputElement;
    expect(url.value).toBe('http://utility/v1');
    expect(model.value).toBe('utility-model');
  });

  it('a blank utility model stays blank (never invented)', () => {
    render(
      <SettingsForm
        {...baseProps}
        config={{
          provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
          model: 'qwen3',
        }}
      />,
    );
    expect((screen.getByTestId('utility-model') as HTMLInputElement).value).toBe('');
    expect((screen.getByTestId('utility-base-url') as HTMLInputElement).value).toBe('');
  });

  /** A stored rule as the core's `list-rules` would answer. */
  function rule(overrides: Partial<RuleUi> = {}): RuleUi {
    return {
      id: 'rule-1',
      words: ['pacman', '-Syu'],
      decision: 'always',
      tool: 'terminal',
      createdAt: 1700000000000,
      ...overrides,
    };
  }

  it('shows the honest empty state when there are no rules', () => {
    render(<SettingsForm {...baseProps} />);
    expect(screen.getByTestId('rules-section')).toBeTruthy();
    expect(screen.getByTestId('rules-empty').textContent).toContain('No rules yet');
    // No list, no edit buttons, no warning: nothing to show.
    expect(screen.queryByTestId('rules-list')).toBeNull();
    expect(screen.queryByText(/broad command/i)).toBeNull();
  });

  it('lists every rule with its tool, words and decision', () => {
    render(
      <SettingsForm
        {...baseProps}
        rules={[
          rule({ id: 'rule-1', words: ['pacman', '-Syu'], decision: 'always' }),
          rule({ id: 'rule-2', words: ['rm', '-rf'], decision: 'never', tool: 'terminal' }),
        ]}
      />,
    );

    const list = screen.getByTestId('rules-list');
    expect(screen.queryByTestId('rules-empty')).toBeNull();
    const rows = Array.from(list.querySelectorAll('.rule-row'));
    expect(rows).toHaveLength(2);

    // Row 1: tool, space-joined words, Always badge.
    expect(rows[0]?.textContent).toContain('terminal');
    expect(rows[0]?.textContent).toContain('pacman -Syu');
    expect(rows[0]?.querySelector('.rule-always, .rule-decision')?.textContent).toBe('Always');

    // Row 2: the Never badge.
    expect(rows[1]?.textContent).toContain('rm -rf');
    expect(rows[1]?.querySelector('.rule-never, .rule-decision')?.textContent).toBe('Never');
  });

  it('warns about a broad-prefix rule but not an ordinary one', () => {
    render(
      <SettingsForm
        {...baseProps}
        rules={[
          rule({ id: 'rule-1', words: ['sudo', 'pacman', '-Syu'] }),
          rule({ id: 'rule-2', words: ['pacman', '-Syu'] }),
        ]}
      />,
    );

    // The broad rule (first word `sudo`) carries the visible warning.
    expect(screen.getByTestId('rule-warning-rule-1').textContent).toContain('Broad prefix');
    // The ordinary rule carries none.
    expect(screen.queryByTestId('rule-warning-rule-2')).toBeNull();
  });

  it('asks for the rules when the section mounts', () => {
    const onLoadRules = vi.fn();
    render(<SettingsForm {...baseProps} onLoadRules={onLoadRules} />);
    expect(onLoadRules).toHaveBeenCalledTimes(1);
  });

  it('edit sends the edited words and decision through the prop', () => {
    const onEditRule = vi.fn();
    render(
      <SettingsForm
        {...baseProps}
        rules={[rule({ id: 'rule-1', words: ['pacman', '-Syu'], decision: 'always' })]}
        onEditRule={onEditRule}
      />,
    );

    // Open the editor: the row's CURRENT words and decision are pre-filled.
    fireEvent.click(screen.getByTestId('rule-edit-rule-1'));
    const wordsField = screen.getByLabelText(/Words/i) as HTMLInputElement;
    expect(wordsField.value).toBe('pacman -Syu');
    const decisionRadios = screen.getAllByRole('radio', { name: /Always|Never/ });
    expect((decisionRadios[0] as HTMLInputElement).checked).toBe(true); // always

    // Edit the words and flip the decision to Never, then save.
    fireEvent.change(wordsField, { target: { value: 'npm test' } });
    fireEvent.click(screen.getByRole('radio', { name: /Never/ }));
    fireEvent.click(screen.getByTestId('rule-save-rule-1'));

    expect(onEditRule).toHaveBeenCalledOnce();
    expect(onEditRule).toHaveBeenCalledWith('rule-1', {
      words: ['npm', 'test'],
      decision: 'never',
    });
  });

  it('refuses to save an edit with empty words (nothing is sent)', () => {
    const onEditRule = vi.fn();
    render(
      <SettingsForm {...baseProps} rules={[rule({ id: 'rule-1' })]} onEditRule={onEditRule} />,
    );

    fireEvent.click(screen.getByTestId('rule-edit-rule-1'));
    fireEvent.change(screen.getByLabelText(/Words/i), { target: { value: '   ' } });
    fireEvent.click(screen.getByTestId('rule-save-rule-1'));

    // An empty rule would match everything: the form refuses it locally, the
    // same rule the store and schema enforce. Nothing is sent.
    expect(onEditRule).not.toHaveBeenCalled();
  });

  it('the editor warns about a broad prefix as the user types it', () => {
    render(<SettingsForm {...baseProps} rules={[rule({ id: 'rule-1' })]} onEditRule={vi.fn()} />);

    fireEvent.click(screen.getByTestId('rule-edit-rule-1'));
    // The pre-filled words are ordinary: no warning yet.
    expect(screen.queryByTestId('rule-editor-warning')).toBeNull();

    // Type a broad first word: the warning appears before saving.
    fireEvent.change(screen.getByLabelText(/Words/i), { target: { value: 'sudo rm' } });
    expect(screen.getByTestId('rule-editor-warning').textContent).toContain('broad command');
  });

  it('delete calls the delete prop with the rule id', () => {
    const onDeleteRule = vi.fn();
    render(
      <SettingsForm {...baseProps} rules={[rule({ id: 'rule-7' })]} onDeleteRule={onDeleteRule} />,
    );

    fireEvent.click(screen.getByTestId('rule-delete-rule-7'));
    expect(onDeleteRule).toHaveBeenCalledOnce();
    expect(onDeleteRule).toHaveBeenCalledWith('rule-7');
  });
});
