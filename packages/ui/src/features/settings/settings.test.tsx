// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  APPROVAL_TIMEOUT_MAX_SECONDS,
  APPROVAL_TIMEOUT_MIN_SECONDS,
  DEFAULT_SYSTEM_PROMPT,
  IDLE_TIMEOUT_MAX_SECONDS,
  IDLE_TIMEOUT_MIN_SECONDS,
  type ConnectionConfig,
} from '@kleio/protocol';

import type { RuleUi } from '../../state/chat-store.js';
import {
  capabilityBadges,
  contextSizePresentation,
  draftToConfig,
  mergeModelProfiles,
  parseAttachmentMaxMb,
  parseContextSizeOverride,
  parsePositiveInteger,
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
    visionBaseUrl: '',
    visionModel: '',
    attachmentMaxMb: '',
    // Stage 3d item 5: loop detection defaults ON, the reasoning cap blank
    // (the core's 10 000 default), looser reasoning thresholds ON, the output
    // cap blank (not enforced yet), retry-after-text-loop OFF.
    loopDetectionEnabled: true,
    maxReasoningLength: '',
    looserReasoningThresholds: true,
    maxOutputTokens: '',
    retryAfterTextLoop: false,
    // Stage 4a item 2: the save-without-asking toggle defaults OFF.
    memorySaveWithoutAsking: false,
    // Stage 4b item 2: no name by default (the field stays blank).
    userName: '',
    // Fix pass item 3: the preserve-reasoning toggle defaults ON.
    preserveReasoning: true,
    // Stage 3c item 6: the vision setting defaults to Auto.
    vision: 'auto',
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

  /**
   * Fix pass item 1: the form opens with the Connection section selected.
   * These helpers click the left nav so each section's controls are exercised
   * through the new navigation, exactly as a user would.
   */
  function openSection(
    id: 'connection' | 'models' | 'terminal' | 'system-prompt' | 'rules' | 'system-checks',
  ): void {
    fireEvent.click(screen.getByTestId(`settings-nav-button-${id}`));
  }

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

  // Stage 4 follow-up item 3: the store probes the saved connection on load
  // and on chat open (and the core probes in the background at startup), so
  // the form no longer probes on mount — the old `onProbeSaved` prop and its
  // test are gone with it. The store-side coverage lives in chat-store.test.ts.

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

    // The header, the two-pane layout and the actions are direct children of
    // the form card, not each wrapped in their own card-like element. Fix pass
    // item 1: the fields now live inside the layout's content pane rather than
    // as loose children of the card, which is what lets the card itself stay
    // put.
    const childClasses = Array.from(form?.children ?? []).map((child) => child.className);
    expect(childClasses).toContain('settings-layout');
    expect(form?.querySelector('header')).not.toBeNull();
    expect(form?.querySelectorAll('label').length).toBeGreaterThan(0);
    expect(form?.querySelector('footer')).not.toBeNull();
  });

  /**
   * Stage 1.6 item 4, extended by fix pass item 1. The card is a flex column
   * of THREE boxes — a fixed header, the two-pane layout, a fixed footer —
   * and the footer is a SIBLING of the layout, not a child of it. Inside the
   * layout the section navigation sits on the LEFT and the content pane on the
   * RIGHT; the content pane is the only scrolling part of the card.
   *
   * This is the DOM half of the sticky-footer fix. The stylesheet half is
   * checked in `apps/desktop/src/renderer/settings-layout.test.ts`, which reads
   * the real CSS; jsdom has no layout engine, so it cannot say where a box ends
   * up on screen. What it can say is that the arrangement the CSS depends on is
   * the one the component renders: if the footer were put back inside the
   * scrolling container, or the panes removed, this fails.
   */
  it('puts the panes in a layout with the footer as a distinct sibling', () => {
    render(<SettingsForm {...baseProps} />);

    const form = document.querySelector('.settings-form');
    const layout = form?.querySelector('.settings-layout');
    const nav = form?.querySelector('.settings-nav');
    const content = form?.querySelector('.settings-content');
    const footer = form?.querySelector('footer');
    expect(layout).not.toBeNull();
    expect(nav).not.toBeNull();
    expect(content).not.toBeNull();
    expect(footer).not.toBeNull();

    // The layout and the footer are both direct children of the card, so they
    // are adjacent flex items: the panes end where the footer begins and
    // neither can cover the other.
    expect(layout?.parentElement).toBe(form);
    expect(footer?.parentElement).toBe(form);
    expect(layout?.nextElementSibling).toBe(footer);

    // The footer is NOT inside the scrolling container — that is the whole fix.
    // A footer inside it scrolls away with the content and lands below the fold.
    expect(footer?.closest('.settings-content')).toBeNull();

    // The header is fixed too, so only the middle moves.
    expect(form?.querySelector('header')?.parentElement).toBe(form);
    expect(form?.querySelector('header')?.closest('.settings-content')).toBeNull();

    // The nav comes before the content inside the layout (left, then right).
    expect(nav?.parentElement).toBe(layout);
    expect(content?.parentElement).toBe(layout);
    expect(nav?.nextElementSibling).toBe(content);

    // Every field is inside the content pane, so the pane is what scrolls and
    // nothing is left behind outside it.
    const labels = Array.from(form?.querySelectorAll('label') ?? []);
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) {
      expect(label.closest('.settings-content')).toBe(content);
    }
  });

  /**
   * Fix pass item 1. The left nav holds exactly six entries, in this order,
   * and selecting one shows that section's content while the others stay
   * unmounted. The default section is Connection, so a driver (and the user)
   * lands on the Base URL field.
   */
  it('shows seven nav entries in order, with Connection selected by default', () => {
    render(<SettingsForm {...baseProps} />);

    const nav = screen.getByTestId('settings-nav');
    const buttons = Array.from(nav.querySelectorAll('button'));
    expect(buttons.map((button) => button.textContent)).toEqual([
      'Connection',
      'Models',
      'Terminal',
      'System Prompt',
      'Memory',
      'Rules',
      'System Checks',
    ]);

    // Default selection: Connection. Its fields are on screen; the other
    // sections' testids are not (they unmount when not selected).
    expect(screen.getByTestId('settings-section-connection')).toBeTruthy();
    expect(screen.getByTestId('base-url')).toBeTruthy();
    expect(screen.queryByTestId('settings-section-models')).toBeNull();
    expect(screen.queryByTestId('settings-section-rules')).toBeNull();
    expect(screen.queryByTestId('settings-section-terminal')).toBeNull();
    expect(screen.queryByTestId('settings-section-system-prompt')).toBeNull();
    expect(screen.queryByTestId('settings-section-memory')).toBeNull();
    expect(screen.queryByTestId('settings-section-system-checks')).toBeNull();
  });

  it('selecting a nav entry shows that section and hides the others', () => {
    render(
      <SettingsForm
        {...baseProps}
        rules={[
          { id: 'r1', words: ['pacman'], decision: 'always', tool: 'terminal', createdAt: 1 },
        ]}
      />,
    );

    openSection('rules');
    expect(screen.getByTestId('settings-section-rules')).toBeTruthy();
    expect(screen.getByTestId('rules-section')).toBeTruthy();
    expect(screen.queryByTestId('settings-section-connection')).toBeNull();
    expect(screen.queryByTestId('base-url')).toBeNull();

    openSection('models');
    expect(screen.getByTestId('settings-section-models')).toBeTruthy();
    expect(screen.getByTestId('utility-model-section')).toBeTruthy();
    expect(screen.queryByTestId('settings-section-rules')).toBeNull();

    openSection('terminal');
    expect(screen.getByTestId('settings-section-terminal')).toBeTruthy();
    expect(screen.getByTestId('terminal-font-family')).toBeTruthy();
    expect(screen.queryByTestId('settings-section-models')).toBeNull();

    openSection('system-prompt');
    expect(screen.getByTestId('settings-section-system-prompt')).toBeTruthy();
    expect(screen.getByTestId('system-prompt')).toBeTruthy();
    expect(screen.queryByTestId('settings-section-terminal')).toBeNull();

    openSection('system-checks');
    expect(screen.getByTestId('settings-section-system-checks')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Run System Checks' })).toBeTruthy();
    expect(screen.queryByTestId('settings-section-system-prompt')).toBeNull();

    openSection('connection');
    expect(screen.getByTestId('settings-section-connection')).toBeTruthy();
    expect(screen.getByTestId('base-url')).toBeTruthy();
    expect(screen.queryByTestId('settings-section-system-checks')).toBeNull();
  });

  /**
   * The driver contract fix pass item 1 exists for: `.settings-form
   * label:nth-of-type(1) input` must still be the Base URL field, because the
   * real-window drivers (verify-3a-window.mjs configureFakeServer) resolve it
   * that way. The Connection section's markup and order are untouched.
   */
  it('keeps the first label input of the Connection section as the Base URL field', () => {
    render(<SettingsForm {...baseProps} />);

    const connection = screen.getByTestId('settings-section-connection');
    const firstInput = connection.querySelector('label:nth-of-type(1) input');
    expect(firstInput).toBe(screen.getByTestId('base-url'));
  });

  /**
   * Fix pass item 1: the Terminal section's controls are exercised through the
   * nav — the font fields edit the draft, and the Konsole import lands in the
   * draft for Save to persist.
   */
  it('edits the terminal font settings through the nav', () => {
    const onSave = vi.fn();
    render(<SettingsForm {...baseProps} onSave={onSave} />);

    openSection('terminal');
    fireEvent.change(screen.getByTestId('terminal-font-family'), {
      target: { value: 'JetBrains Mono' },
    });
    fireEvent.change(screen.getByTestId('terminal-font-size'), { target: { value: '15' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    const saved = onSave.mock.calls[0]?.[0] as
      | { terminalTheme?: { fontFamily: string; fontSize: number } }
      | undefined;
    expect(saved?.terminalTheme?.fontFamily).toBe('JetBrains Mono');
    expect(saved?.terminalTheme?.fontSize).toBe(15);
  });

  it('imports a Konsole theme into the draft through the nav', async () => {
    const onSave = vi.fn();
    const onImportKonsoleTheme = vi.fn(() =>
      Promise.resolve({
        ok: true,
        theme: {
          fontFamily: 'Konsole Mono',
          fontSize: 12,
          colors: {
            background: '#000000',
            foreground: '#ffffff',
            cursor: '#ffffff',
            selection: '#444444',
            black: '#000000',
            red: '#ff0000',
            green: '#00ff00',
            yellow: '#ffff00',
            blue: '#0000ff',
            magenta: '#ff00ff',
            cyan: '#00ffff',
            white: '#ffffff',
            brightBlack: '#555555',
            brightRed: '#ff5555',
            brightGreen: '#55ff55',
            brightYellow: '#ffff55',
            brightBlue: '#5555ff',
            brightMagenta: '#ff55ff',
            brightCyan: '#55ffff',
            brightWhite: '#ffffff',
          },
        },
      }),
    );
    render(
      <SettingsForm {...baseProps} onSave={onSave} onImportKonsoleTheme={onImportKonsoleTheme} />,
    );

    openSection('terminal');
    fireEvent.click(screen.getByTestId('import-konsole-theme'));

    // The draft carries the imported theme; nothing is saved until Save. (The
    // "Imported" message lives in the Connection section's state, which is not
    // mounted while Terminal is selected — the draft itself is the evidence.)
    await vi.waitFor(() => {
      expect((screen.getByTestId('terminal-font-family') as HTMLInputElement).value).toBe(
        'Konsole Mono',
      );
    });
    expect((screen.getByTestId('terminal-font-size') as HTMLInputElement).value).toBe('12');
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const saved = onSave.mock.calls[0]?.[0] as
      | { terminalTheme?: { fontFamily: string } }
      | undefined;
    expect(saved?.terminalTheme?.fontFamily).toBe('Konsole Mono');
  });

  /**
   * Fix pass item 1: the System Prompt section's textarea and Reset button are
   * exercised through the nav — typing updates the draft, Reset fills in the
   * default text, and Save carries it.
   *
   * Fix pass item 2: the reset text and the saved value are now pinned to the
   * SHARED `DEFAULT_SYSTEM_PROMPT` constant, character for character.
   */
  it('edits the system prompt and resets it to the default through the nav', () => {
    const onSave = vi.fn();
    render(<SettingsForm {...baseProps} onSave={onSave} />);

    openSection('system-prompt');
    const textarea = screen.getByTestId('system-prompt') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'custom prompt' } });
    expect(textarea.value).toBe('custom prompt');

    fireEvent.click(screen.getByTestId('reset-system-prompt'));
    // The reset text is the SHARED default constant, exactly — not blank and
    // not the custom text. Character-for-character, because the core sends
    // this same string when the prompt was never saved.
    expect((screen.getByTestId('system-prompt') as HTMLTextAreaElement).value).toBe(
      DEFAULT_SYSTEM_PROMPT,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const saved = onSave.mock.calls[0]?.[0] as { systemPrompt?: string } | undefined;
    expect(saved?.systemPrompt).toBe(DEFAULT_SYSTEM_PROMPT);
  });

  /**
   * Fix pass item 2: the three-way save semantics at the form level.
   *
   * - never touched (`systemPrompt` undefined in the draft) → the field is
   *   ABSENT from the saved config, so the core sends the default;
   * - saved empty (`''`) → the field IS present and empty, so the core sends
   *   no global layer;
   * - saved non-empty → the verbatim value.
   */
  it('saves an untouched system prompt as absent, an empty one as empty, a typed one verbatim', () => {
    // (1) Never touched: Save carries NO systemPrompt field at all.
    const untouched = vi.fn();
    render(<SettingsForm {...baseProps} onSave={untouched} />);
    openSection('system-prompt');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const savedUntouched = untouched.mock.calls[0]?.[0] as { systemPrompt?: string } | undefined;
    expect(savedUntouched?.systemPrompt).toBeUndefined();
    cleanup();

    // (2) Saved empty: the user cleared the box and saved. The field is an
    // empty string — present, but empty — never dropped back to absent.
    const emptySave = vi.fn();
    render(<SettingsForm {...baseProps} onSave={emptySave} />);
    openSection('system-prompt');
    const textarea = screen.getByTestId('system-prompt') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'was something' } });
    fireEvent.change(textarea, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const savedEmpty = emptySave.mock.calls[0]?.[0] as { systemPrompt?: string } | undefined;
    expect(savedEmpty?.systemPrompt).toBe('');
    cleanup();

    // (3) Saved non-empty: verbatim.
    const typedSave = vi.fn();
    render(<SettingsForm {...baseProps} onSave={typedSave} />);
    openSection('system-prompt');
    fireEvent.change(screen.getByTestId('system-prompt') as HTMLTextAreaElement, {
      target: { value: 'You are a pirate. Arr.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const savedTyped = typedSave.mock.calls[0]?.[0] as { systemPrompt?: string } | undefined;
    expect(savedTyped?.systemPrompt).toBe('You are a pirate. Arr.');
  });

  /**
   * Stage 4b item 2: the "What should Kleio call you?" field. Optional, one
   * line, 40 characters at most. Blank means no name — the saved config
   * carries NO field, so the request body and the chat UI stay as they are
   * now. NOT a memory: a setting, so it applies with memory off and in
   * temporary chats.
   */
  it('saves the name when typed; a blank name saves nothing', () => {
    // Typed: the name rides the saved config, trimmed.
    const onSave = vi.fn();
    render(<SettingsForm {...baseProps} onSave={onSave} />);
    openSection('system-prompt');
    fireEvent.change(screen.getByTestId('user-name'), { target: { value: '  Jon  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const saved = onSave.mock.calls[0]?.[0] as { userName?: string } | undefined;
    expect(saved?.userName).toBe('Jon');
    cleanup();

    // Blank (or spaces only): NO field at all — the request body and the UI
    // stay exactly as they are now.
    const blankSave = vi.fn();
    render(<SettingsForm {...baseProps} onSave={blankSave} />);
    openSection('system-prompt');
    fireEvent.change(screen.getByTestId('user-name'), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const savedBlank = blankSave.mock.calls[0]?.[0] as { userName?: string } | undefined;
    expect(savedBlank?.userName).toBeUndefined();
    cleanup();
    // (the trailing cleanup of this test is below)
  });

  /**
   * Stage 4b item 2: a value over 40 characters is truncated to the cap, not
   * refused — tested on `draftToConfig` directly, because the input's
   * maxLength already stops a typed event at 40 (a paste could exceed it, and
   * the config builder is where the cap must hold).
   */
  it('a name over the cap is truncated to 40, not refused', () => {
    const config = draftToConfig(draft({ model: 'qwen3', userName: 'x'.repeat(60) }));
    expect(config.userName).toBe('x'.repeat(40));
    // The cap is on the config, so a blank draft still saves nothing.
    expect(draftToConfig(draft({ model: 'qwen3', userName: '' })).userName).toBeUndefined();
  });

  it('shows the name field only in the System Prompt section, loaded from the config', () => {
    // No field before the section is opened.
    render(<SettingsForm {...baseProps} />);
    expect(screen.queryByTestId('user-name')).toBeNull();

    cleanup();
    // The field shows the saved name (round-trips from the config).
    const config: ConnectionConfig = {
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      userName: 'Jon',
    };
    render(<SettingsForm {...baseProps} config={config} />);
    openSection('system-prompt');
    expect((screen.getByTestId('user-name') as HTMLInputElement).value).toBe('Jon');
    expect(
      screen.getByText(/Not a memory — it applies with memory off and in temporary chats\./),
    ).toBeTruthy();
    cleanup();
  });

  /**
   * Fix pass item 1: the System Checks section runs the doctor through the
   * nav and renders the results.
   */
  it('runs the system checks through the nav and shows the results', async () => {
    const onRunDoctor = vi.fn(() =>
      Promise.resolve([
        { name: 'sqlite', ok: true, detail: 'ok' },
        { name: 'data folder', ok: false, detail: 'read-only', fix: 'chmod u+w' },
      ]),
    );
    render(<SettingsForm {...baseProps} onRunDoctor={onRunDoctor} />);

    openSection('system-checks');
    fireEvent.click(screen.getByRole('button', { name: 'Run System Checks' }));

    expect(onRunDoctor).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      expect(screen.getByTestId('doctor-results')).toBeTruthy();
    });
    const results = screen.getByTestId('doctor-results');
    expect(results.textContent).toContain('sqlite');
    expect(results.textContent).toContain('data folder');
    // The failed check carries its fix line; the passing one does not.
    expect(results.textContent).toContain('Fix: chmod u+w');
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

  /**
   * Fix pass item 1: the utility model lives in the "Models" section now, so
   * every test that touches its fields navigates there first — the same path a
   * user takes through the left nav.
   */
  function openModels(): void {
    fireEvent.click(screen.getByTestId('settings-nav-button-models'));
  }

  /**
   * Fix pass item 1: the rules live in the "Rules" section now, so every test
   * that touches their controls navigates there first.
   */
  function openRules(): void {
    fireEvent.click(screen.getByTestId('settings-nav-button-rules'));
  }

  it('shows the utility model section with its fallback notice', () => {
    render(<SettingsForm {...baseProps} />);
    openModels();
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
    openModels();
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
    openModels();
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
    openRules();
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
    openRules();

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

  /**
   * Fix pass item 4: the row's three parts must be SEPARATE elements — tool
   * chip, monospace words, decision label — each carrying its own class. The
   * rows used to run together ("terminalcd ~/Documents/…Always") because the
   * parts were inline spans with no visual separation; a regression to
   * run-together markup (missing chip, missing words element, missing label)
   * fails here.
   */
  it('renders each rule row as a separate tool chip, monospace words and decision label', () => {
    render(
      <SettingsForm
        {...baseProps}
        rules={[
          rule({ id: 'rule-1', words: ['pacman', '-Syu'], decision: 'always' }),
          rule({ id: 'rule-2', words: ['rm', '-rf'], decision: 'never' }),
        ]}
      />,
    );
    openRules();

    const rows = Array.from(screen.getByTestId('rules-list').querySelectorAll('.rule-row'));
    expect(rows).toHaveLength(2);

    // The row is a list item with exactly the three part elements — no extra
    // spans run together with them.
    for (const row of rows) {
      expect(row.tagName).toBe('LI');
      expect(row.querySelectorAll('span.rule-tool')).toHaveLength(1);
      expect(row.querySelectorAll('span.rule-words')).toHaveLength(1);
      expect(row.querySelectorAll('.rule-decision')).toHaveLength(1);
    }

    // Row 1: the chip's text IS the tool name; the words element carries the
    // space-joined words; the label reads "Always".
    const [first, second] = rows;
    expect(first?.querySelector('.rule-tool')?.textContent).toBe('terminal');
    expect(first?.querySelector('.rule-words')?.textContent).toBe('pacman -Syu');
    expect(first?.querySelector('.rule-decision')?.textContent).toBe('Always');
    expect(first?.querySelector('.rule-decision')?.classList.contains('rule-always')).toBe(true);

    // Row 2: the Never label, classed as the Never modifier.
    expect(second?.querySelector('.rule-decision')?.textContent).toBe('Never');
    expect(second?.querySelector('.rule-decision')?.classList.contains('rule-never')).toBe(true);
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
    openRules();

    // The broad rule (first word `sudo`) carries the visible warning.
    expect(screen.getByTestId('rule-warning-rule-1').textContent).toContain('Broad prefix');
    // The ordinary rule carries none.
    expect(screen.queryByTestId('rule-warning-rule-2')).toBeNull();
  });

  it('asks for the rules when the form mounts', () => {
    // The store's `state.rules` feeds the section whatever section is selected;
    // the ask happens once on mount so the Rules section is never stale when
    // the user navigates to it.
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
    openRules();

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
    openRules();

    fireEvent.click(screen.getByTestId('rule-edit-rule-1'));
    fireEvent.change(screen.getByLabelText(/Words/i), { target: { value: '   ' } });
    fireEvent.click(screen.getByTestId('rule-save-rule-1'));

    // An empty rule would match everything: the form refuses it locally, the
    // same rule the store and schema enforce. Nothing is sent.
    expect(onEditRule).not.toHaveBeenCalled();
  });

  it('the editor warns about a broad prefix as the user types it', () => {
    render(<SettingsForm {...baseProps} rules={[rule({ id: 'rule-1' })]} onEditRule={vi.fn()} />);
    openRules();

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
    openRules();

    fireEvent.click(screen.getByTestId('rule-delete-rule-7'));
    expect(onDeleteRule).toHaveBeenCalledOnce();
    expect(onDeleteRule).toHaveBeenCalledWith('rule-7');
  });
});

/**
 * Stage 3c item 1: the capability badges in the Models section. Detection is
 * best-effort — "unknown" is the honest state when neither the server nor a
 * manual switch says anything, never a claim the model lacks the feature.
 */
describe('capability badges (stage 3c item 1)', () => {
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

  function openModels(): void {
    fireEvent.click(screen.getByTestId('settings-nav-button-models'));
  }

  it('says unknown when the server reported nothing', () => {
    render(<SettingsForm {...baseProps} />);
    openModels();
    expect(screen.getByTestId('capability-badge-vision').textContent).toBe('Vision: unknown');
    expect(screen.getByTestId('capability-badge-audio-input').textContent).toBe(
      'Audio input: unknown',
    );
  });

  it('shows the detected values when the server reports them', () => {
    render(
      <SettingsForm
        {...baseProps}
        probeStatus="reachable"
        connectionState={{
          reachable: true,
          models: ['qwen3'],
          detectedCapabilities: { vision: true, audioInput: false },
        }}
      />,
    );
    openModels();
    expect(screen.getByTestId('capability-badge-vision').textContent).toBe('Vision: on');
    expect(screen.getByTestId('capability-badge-audio-input').textContent).toBe('Audio input: off');
  });

  it('a manual flag wins over detection in the badge list', () => {
    // The manual layer is not editable yet, but the merge rule is pinned here
    // so the display and `resolveCapabilities` cannot drift apart.
    const badges = capabilityBadges({ vision: true }, { vision: false });
    expect(badges[0]).toEqual({ label: 'Vision', value: 'off', source: 'manual' });
    expect(badges[1]).toEqual({ label: 'Audio input', value: 'unknown', source: 'unknown' });
  });

  it('the capability section lives in the Models section', () => {
    render(<SettingsForm {...baseProps} />);
    openModels();
    expect(screen.getByTestId('capability-badges-section')).toBeTruthy();
    expect(screen.getByTestId('capability-badges')).toBeTruthy();
  });
});

describe('attachment cap field (stage 3c item 3)', () => {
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

  function openModels(): void {
    fireEvent.click(screen.getByTestId('settings-nav-button-models'));
  }

  it('treats a blank or unusable cap field as no cap at all (full resolution)', () => {
    // Blank is the DEFAULT state — the absence of a setting, never a zero.
    for (const blank of ['', '   ', 'abc', '0', '-5', '1.5', '10000']) {
      expect(parseAttachmentMaxMb(blank)).toBeUndefined();
      expect(draftToConfig(draft({ attachmentMaxMb: blank })).attachmentMaxMb).toBeUndefined();
    }
  });

  it('keeps a typed cap that is inside the protocol bounds', () => {
    expect(parseAttachmentMaxMb('5')).toBe(5);
    expect(draftToConfig(draft({ attachmentMaxMb: '5' })).attachmentMaxMb).toBe(5);
    expect(draftToConfig(draft({ attachmentMaxMb: ' 1024 ' })).attachmentMaxMb).toBe(1024);
  });

  it('the cap section lives in the Models section, off by default', () => {
    render(<SettingsForm {...baseProps} />);
    openModels();
    expect(screen.getByTestId('attachment-cap-section')).toBeTruthy();
    const field = screen.getByTestId('attachment-max-mb') as HTMLInputElement;
    // Off by default: the field starts blank — full resolution, no downscaling.
    expect(field.value).toBe('');
    // The help text says the server may limit image tokens itself.
    expect(screen.getByTestId('attachment-cap-section').textContent).toContain('server may limit');
  });

  it('a saved cap comes back in the field', () => {
    const config = {
      provider: {
        id: 'unsloth' as const,
        name: 'Unsloth Studio',
        type: 'openai-compatible' as const,
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      attachmentMaxMb: 7,
    };
    render(<SettingsForm {...baseProps} config={config} />);
    openModels();
    expect((screen.getByTestId('attachment-max-mb') as HTMLInputElement).value).toBe('7');
  });
});

describe('loop detection settings (stage 3d item 5)', () => {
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

  function openModels(): void {
    fireEvent.click(screen.getByTestId('settings-nav-button-models'));
  }

  it('the section lives in the Models section, ON by default', () => {
    render(<SettingsForm {...baseProps} />);
    openModels();
    expect(screen.getByTestId('loop-detection-section')).toBeTruthy();
    const master = screen.getByTestId('loop-detection-enabled') as HTMLInputElement;
    // ON by default: the master switch starts checked.
    expect(master.checked).toBe(true);
    // The reasoning cap starts blank (the core's 10 000 default applies).
    const cap = screen.getByTestId('max-reasoning-length') as HTMLInputElement;
    expect(cap.value).toBe('');
    // The looser-reasoning toggle starts ON.
    const looser = screen.getByTestId('looser-reasoning-thresholds') as HTMLInputElement;
    expect(looser.checked).toBe(true);
  });

  it('a saved config comes back in the fields', () => {
    const config = {
      provider: {
        id: 'unsloth' as const,
        name: 'Unsloth Studio',
        type: 'openai-compatible' as const,
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      loopDetectionEnabled: false,
      maxReasoningLength: 5000,
      looserReasoningThresholds: false,
      maxOutputTokens: 2048,
      retryAfterTextLoop: true,
    };
    render(<SettingsForm {...baseProps} config={config} />);
    openModels();
    expect((screen.getByTestId('loop-detection-enabled') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId('max-reasoning-length') as HTMLInputElement).value).toBe('5000');
    expect((screen.getByTestId('looser-reasoning-thresholds') as HTMLInputElement).checked).toBe(
      false,
    );
  });

  it('draftToConfig carries the loop detection fields', () => {
    const config = draftToConfig(
      draft({
        model: 'qwen3',
        loopDetectionEnabled: false,
        maxReasoningLength: '5000',
        looserReasoningThresholds: false,
        maxOutputTokens: '2048',
        retryAfterTextLoop: true,
      }),
    );
    expect(config.loopDetectionEnabled).toBe(false);
    expect(config.maxReasoningLength).toBe(5000);
    expect(config.looserReasoningThresholds).toBe(false);
    expect(config.maxOutputTokens).toBe(2048);
    expect(config.retryAfterTextLoop).toBe(true);
  });

  it('draftToConfig drops a blank or junk cap so the core default applies', () => {
    for (const blank of ['', '   ', 'abc', '0', '-5', '1.5']) {
      const config = draftToConfig(draft({ model: 'qwen3', maxReasoningLength: blank }));
      expect(config.maxReasoningLength).toBeUndefined();
      const output = draftToConfig(draft({ model: 'qwen3', maxOutputTokens: blank }));
      expect(output.maxOutputTokens).toBeUndefined();
    }
  });

  it('parsePositiveInteger treats a blank or unusable field as no value', () => {
    for (const blank of ['', '   ', 'abc', '0', '-5', '1.5']) {
      expect(parsePositiveInteger(blank)).toBeUndefined();
    }
    expect(parsePositiveInteger('5000')).toBe(5000);
    expect(parsePositiveInteger(' 1024 ')).toBe(1024);
  });
});

describe('memory save-without-asking toggle (stage 4a item 2)', () => {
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

  function openMemory(): void {
    fireEvent.click(screen.getByTestId('settings-nav-button-memory'));
  }

  it('the section lives in the nav and the toggle defaults OFF (a save asks)', () => {
    render(<SettingsForm {...baseProps} />);
    openMemory();
    expect(screen.getByTestId('memory-section')).toBeTruthy();
    const box = screen.getByTestId('memory-save-without-asking') as HTMLInputElement;
    // OFF by default: a save asks for approval like every mutating action.
    expect(box.checked).toBe(false);
  });

  it('a saved config comes back checked', () => {
    const config = {
      provider: {
        id: 'unsloth' as const,
        name: 'Unsloth Studio',
        type: 'openai-compatible' as const,
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      memorySaveWithoutAsking: true,
    };
    render(<SettingsForm {...baseProps} config={config} />);
    openMemory();
    expect((screen.getByTestId('memory-save-without-asking') as HTMLInputElement).checked).toBe(
      true,
    );
  });

  it('draftToConfig carries the toggle explicitly', () => {
    const on = draftToConfig(draft({ model: 'qwen3', memorySaveWithoutAsking: true }));
    expect(on.memorySaveWithoutAsking).toBe(true);
    const off = draftToConfig(draft({ model: 'qwen3', memorySaveWithoutAsking: false }));
    expect(off.memorySaveWithoutAsking).toBe(false);
  });
});

describe('preserve-reasoning toggle (fix pass item 3)', () => {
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

  function openModels(): void {
    fireEvent.click(screen.getByTestId('settings-nav-button-models'));
  }

  it('the toggle defaults ON (checked) and says what it decides', () => {
    render(<SettingsForm {...baseProps} />);
    openModels();
    expect(screen.getByTestId('preserve-reasoning-section')).toBeTruthy();
    const box = screen.getByTestId('preserve-reasoning') as HTMLInputElement;
    expect(box.checked).toBe(true);
    // The help text says the stored copy is always kept; the setting gates
    // only what rides back to the model.
    expect(screen.getByTestId('preserve-reasoning-section').textContent).toContain('always kept');
  });

  it('unchecking it writes preserveReasoning: false for the draft model', () => {
    const onSave = vi.fn();
    // A saved model id, so the draft carries a profile (an empty model is the
    // absence of one — see the draftToConfig test below).
    const config = {
      provider: {
        id: 'unsloth' as const,
        name: 'Unsloth Studio',
        type: 'openai-compatible' as const,
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
    };
    render(<SettingsForm {...baseProps} config={config} onSave={onSave} />);
    openModels();
    const box = screen.getByTestId('preserve-reasoning') as HTMLInputElement;
    fireEvent.click(box);
    expect(box.checked).toBe(false);
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    fireEvent.click(save);
    const saved = onSave.mock.calls[0]?.[0];
    expect(saved?.modelProfiles?.['qwen3']?.preserveReasoning).toBe(false);
  });

  it('a saved profile comes back checked; a saved false comes back unchecked', () => {
    const config = {
      provider: {
        id: 'unsloth' as const,
        name: 'Unsloth Studio',
        type: 'openai-compatible' as const,
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      modelProfiles: { qwen3: { preserveReasoning: false } },
    };
    render(<SettingsForm {...baseProps} config={config} />);
    openModels();
    expect((screen.getByTestId('preserve-reasoning') as HTMLInputElement).checked).toBe(false);
  });

  it('a draft without a model id carries no profile (the absence of one)', () => {
    const config = draftToConfig(draft({ model: '', preserveReasoning: false }));
    expect(config.modelProfiles).toBeUndefined();
  });

  it('a draft with a model id carries the profile, explicitly', () => {
    const on = draftToConfig(draft({ model: 'qwen3', preserveReasoning: true }));
    expect(on.modelProfiles?.['qwen3']?.preserveReasoning).toBe(true);
    const off = draftToConfig(draft({ model: 'qwen3', preserveReasoning: false }));
    expect(off.modelProfiles?.['qwen3']?.preserveReasoning).toBe(false);
  });

  /**
   * Item 2: the form MERGES the draft's model into the saved profiles instead
   * of replacing the map. The old code wrote `{ [model]: {...} }` — a fresh
   * one-model object — so every other model's saved profile was erased by the
   * next Save, flags included.
   */
  it('merging keeps other models and their flags', () => {
    const saved = {
      'other-model': { preserveReasoning: false },
      'third-model': { preserveReasoning: true },
    };
    const merged = mergeModelProfiles(saved, 'qwen3', { preserveReasoning: false });
    expect(merged).toEqual({
      'other-model': { preserveReasoning: false },
      'third-model': { preserveReasoning: true },
      qwen3: { preserveReasoning: false },
    });
    // The saved map itself is never mutated — the merge returns a new object.
    expect(saved).toEqual({
      'other-model': { preserveReasoning: false },
      'third-model': { preserveReasoning: true },
    });
  });

  it('draftToConfig merges the draft model into the saved profiles', () => {
    const saved = { 'other-model': { preserveReasoning: false } };
    const config = draftToConfig(draft({ model: 'qwen3', preserveReasoning: false }), saved);
    expect(config.modelProfiles).toEqual({
      'other-model': { preserveReasoning: false },
      // Stage 3c item 6: the vision setting rides the same profile, written
      // explicitly so the saved choice always round-trips.
      qwen3: { preserveReasoning: false, vision: 'auto' },
    });
  });

  it('an empty merge result stays absent rather than an empty object', () => {
    expect(mergeModelProfiles(undefined, '', undefined)).toBeUndefined();
    expect(mergeModelProfiles({}, '', { preserveReasoning: true })).toBeUndefined();
  });

  /**
   * Item 2, the user-visible half: changing the model in the form shows THAT
   * model's saved values. The toggle used to carry over the previous model's
   * state; it now reads the newly selected model's saved profile.
   */
  it('changing the model shows that model s saved values', () => {
    const config = {
      provider: {
        id: 'unsloth' as const,
        name: 'Unsloth Studio',
        type: 'openai-compatible' as const,
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      modelProfiles: {
        qwen3: { preserveReasoning: true },
        llama: { preserveReasoning: false },
      },
    };
    render(<SettingsForm {...baseProps} config={config} />);
    // The model select lives in the Connection section, the toggle in Models.
    // The saved model's toggle comes back as saved.
    openModels();
    expect((screen.getByTestId('preserve-reasoning') as HTMLInputElement).checked).toBe(true);
    // Switch the model: the toggle now shows the OTHER model's saved value.
    // The select element is re-queried after every section switch: the content
    // pane is a different node per section, so a stale reference would write
    // into a detached element.
    const changeModel = (value: string): void => {
      fireEvent.click(screen.getByTestId('settings-nav-button-connection'));
      const select = screen.getByTestId('model-select') as HTMLSelectElement;
      fireEvent.change(select, { target: { value } });
    };
    changeModel('llama');
    openModels();
    expect((screen.getByTestId('preserve-reasoning') as HTMLInputElement).checked).toBe(false);
    // And back again: the first model's value is still what was saved.
    changeModel('qwen3');
    openModels();
    expect((screen.getByTestId('preserve-reasoning') as HTMLInputElement).checked).toBe(true);
    // A third model with no saved profile reads the default: ON.
    changeModel('mistral');
    openModels();
    expect((screen.getByTestId('preserve-reasoning') as HTMLInputElement).checked).toBe(true);
  });

  /** Item 2: a Save keeps every other model's profile on disk. */
  it('a save keeps the other models profiles', () => {
    const onSave = vi.fn();
    const config = {
      provider: {
        id: 'unsloth' as const,
        name: 'Unsloth Studio',
        type: 'openai-compatible' as const,
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      modelProfiles: {
        'other-model': { preserveReasoning: false },
        qwen3: { preserveReasoning: true },
      },
    };
    render(<SettingsForm {...baseProps} config={config} onSave={onSave} />);
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    fireEvent.click(save);
    const saved = onSave.mock.calls[0]?.[0];
    expect(saved?.modelProfiles).toEqual({
      'other-model': { preserveReasoning: false },
      qwen3: { preserveReasoning: true, vision: 'auto' },
    });
  });
});

describe('vision model setting (stage 3c item 6)', () => {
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

  function openModels(): void {
    fireEvent.click(screen.getByTestId('settings-nav-button-models'));
  }

  it('drops a blank vision model (the absence of one)', () => {
    expect(
      draftToConfig(draft({ visionBaseUrl: '', visionModel: '' })).visionModel,
    ).toBeUndefined();
    // A model id without a base URL is not a vision model either.
    expect(draftToConfig(draft({ visionModel: 'vision-model' })).visionModel).toBeUndefined();
    expect(draftToConfig(draft({ visionBaseUrl: 'http://v/v1' })).visionModel).toBeUndefined();
  });

  it('keeps a typed vision model (provider + model)', () => {
    const config = draftToConfig(
      draft({ visionBaseUrl: 'http://v/v1', visionModel: 'vision-model' }),
    );
    expect(config.visionModel?.model).toBe('vision-model');
    expect(config.visionModel?.provider.baseUrl).toBe('http://v/v1');
  });

  it('the vision section lives in the Models section, blank by default', () => {
    render(<SettingsForm {...baseProps} />);
    openModels();
    expect(screen.getByTestId('vision-model-section')).toBeTruthy();
    const url = screen.getByTestId('vision-base-url') as HTMLInputElement;
    const model = screen.getByTestId('vision-model') as HTMLInputElement;
    // Blank by default: no vision model configured.
    expect(url.value).toBe('');
    expect(model.value).toBe('');
    // The help text says what happens when it is blank.
    expect(screen.getByTestId('vision-model-section').textContent).toContain('no-vision prompt');
  });

  it('a saved vision model comes back in the fields', () => {
    const config = {
      provider: {
        id: 'unsloth' as const,
        name: 'Unsloth Studio',
        type: 'openai-compatible' as const,
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      visionModel: {
        provider: {
          id: 'vision' as const,
          name: 'Vision model',
          type: 'openai-compatible' as const,
          baseUrl: 'http://v/v1',
        },
        model: 'vision-model',
      },
    };
    render(<SettingsForm {...baseProps} config={config} />);
    openModels();
    expect((screen.getByTestId('vision-base-url') as HTMLInputElement).value).toBe('http://v/v1');
    expect((screen.getByTestId('vision-model') as HTMLInputElement).value).toBe('vision-model');
  });
});

/**
 * Stage 3c item 6: the per-model VISION setting beside "Preserve reasoning".
 * Three states (Auto / On / Off) because "the server said nothing" and "the
 * user turned vision off for this model" are different answers, and only the
 * manual layer may contradict a detection.
 */
describe('vision setting (stage 3c item 6)', () => {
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

  /** A saved config carrying the given model profiles. */
  function configWithProfiles(modelProfiles: ConnectionConfig['modelProfiles']): ConnectionConfig {
    return {
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      ...(modelProfiles !== undefined ? { modelProfiles } : {}),
    };
  }

  function openModels(): void {
    fireEvent.click(screen.getByTestId('settings-nav-button-models'));
  }

  function visionSelect(): HTMLSelectElement {
    // Re-queried every time: the content pane is a different node per section,
    // so a reference taken before a section switch is detached and a change on
    // it would silently do nothing.
    return screen.getByTestId('vision-setting') as HTMLSelectElement;
  }

  it('the setting sits beside the toggle and defaults to Auto', () => {
    render(<SettingsForm {...baseProps} />);
    openModels();
    expect(screen.getByTestId('vision-setting-section')).toBeTruthy();
    // Beside "Preserve reasoning": both in the Models section, the setting's
    // section right after the toggle's.
    const section = screen.getByTestId('settings-section-models');
    const toggle = screen.getByTestId('preserve-reasoning-section');
    const setting = screen.getByTestId('vision-setting-section');
    expect(section.contains(toggle)).toBe(true);
    expect(section.contains(setting)).toBe(true);
    expect(toggle.compareDocumentPosition(setting) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Auto is the default: the server's detection decides.
    expect(visionSelect().value).toBe('auto');
  });

  it('choosing On writes the setting for the draft model', () => {
    const onSave = vi.fn();
    render(<SettingsForm {...baseProps} config={configWithProfiles(undefined)} onSave={onSave} />);
    openModels();
    fireEvent.change(visionSelect(), { target: { value: 'on' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement);
    expect(onSave.mock.calls[0]?.[0]?.modelProfiles?.['qwen3']?.vision).toBe('on');
  });

  it('choosing Off writes the setting for the draft model', () => {
    const onSave = vi.fn();
    render(<SettingsForm {...baseProps} config={configWithProfiles(undefined)} onSave={onSave} />);
    openModels();
    fireEvent.change(visionSelect(), { target: { value: 'off' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement);
    expect(onSave.mock.calls[0]?.[0]?.modelProfiles?.['qwen3']?.vision).toBe('off');
  });

  it('a saved setting comes back, and another model keeps its own', () => {
    const config = configWithProfiles({ qwen3: { vision: 'on' }, llama: { vision: 'off' } });
    render(<SettingsForm {...baseProps} config={config} />);
    openModels();
    expect(visionSelect().value).toBe('on');
    // Changing the model shows THAT model's saved setting (the select lives in
    // the Connection section, so it is re-queried after the switch).
    fireEvent.click(screen.getByTestId('settings-nav-button-connection'));
    fireEvent.change(screen.getByTestId('model-select') as HTMLSelectElement, {
      target: { value: 'llama' },
    });
    openModels();
    expect(visionSelect().value).toBe('off');
  });

  it("a saved 'on' shows on the badge even when the server reported no vision", () => {
    render(
      <SettingsForm
        {...baseProps}
        config={configWithProfiles({ qwen3: { vision: 'on' } })}
        connectionState={{ reachable: true, models: ['qwen3'], detectedCapabilities: {} }}
      />,
    );
    openModels();
    expect(screen.getByTestId('capability-badge-vision').textContent).toBe('Vision: on');
  });

  it('Auto with no detection shows unknown on the badge', () => {
    // Auto defers to the detection, and nothing at all is honestly unknown —
    // never a claim that the model lacks vision.
    render(
      <SettingsForm
        {...baseProps}
        config={configWithProfiles({ qwen3: { vision: 'auto' } })}
        connectionState={{ reachable: true, models: ['qwen3'], detectedCapabilities: {} }}
      />,
    );
    openModels();
    expect(screen.getByTestId('capability-badge-vision').textContent).toBe('Vision: unknown');
  });

  it('the merge keeps the setting alongside the other flags', () => {
    const merged = mergeModelProfiles({ llama: { preserveReasoning: false } }, 'qwen3', {
      preserveReasoning: true,
      vision: 'on',
    });
    expect(merged).toEqual({
      llama: { preserveReasoning: false },
      qwen3: { preserveReasoning: true, vision: 'on' },
    });
  });
});
