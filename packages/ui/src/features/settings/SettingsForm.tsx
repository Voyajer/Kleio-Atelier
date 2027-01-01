import { useEffect, useRef, useState } from 'react';
import {
  APPROVAL_TIMEOUT_DEFAULT_SECONDS,
  APPROVAL_TIMEOUT_MAX_SECONDS,
  APPROVAL_TIMEOUT_MIN_SECONDS,
  ATTACHMENT_MAX_MB_MAX,
  ATTACHMENT_MAX_MB_MIN,
  DEFAULT_SYSTEM_PROMPT,
  IDLE_TIMEOUT_DEFAULT_SECONDS,
  IDLE_TIMEOUT_MAX_SECONDS,
  IDLE_TIMEOUT_MIN_SECONDS,
  USER_NAME_MAX_LENGTH,
  effectiveContextSize,
  isBroadPrefixRule,
  type ConnectionConfig,
  type ConnectionState,
  type DetectedCapabilities,
  type VisionSetting,
} from '@kleio/protocol';

import type { RuleUi } from '../../state/chat-store.js';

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
  /**
   * What the connection status actually is, so the status line never claims
   * "not reached" for a probe that was never sent (pre-Part-2a fix):
   *
   * - `'unchecked'` — no probe has run yet (startup has not probed, or the
   *   saved config was just applied).
   * - `'checking'` — a probe is in flight right now.
   * - `'reachable'` — the last probe reached the server.
   * - `'unreachable'` — the last probe failed; `connectionState.error` and
   *   `connectionState.probeTimedOut` carry the reason.
   */
  probeStatus: 'unchecked' | 'checking' | 'reachable' | 'unreachable';
  /**
   * Whether an API key is currently stored in the system keyring. The UI never
   * receives the key itself, only this boolean (DESIGN.md section 4).
   *
   * Stage 4 follow-up item 3: the store probes the saved connection on load
   * and on chat open (and the core probes in the background at startup), so
   * the form no longer probes on mount — the old `onProbeSaved` prop is gone.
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
  /**
   * Stage 2d fix item 2: the stored Always/Never rules, oldest first — the same
   * list `list-rules` answers with (the store's `state.rules`). Empty means
   * "no rules yet", which is the honest empty state, never an error.
   */
  rules: RuleUi[];
  /**
   * Stage 2d fix item 2: load the rules when the section mounts. The store
   * already sets `state.rules` from the `list-rules` result; this only asks it
   * to. Absent on a connection that cannot list rules (tests, headless host) —
   * the section then shows whatever `rules` it was given.
   */
  onLoadRules?: () => void;
  /**
   * Stage 2d fix item 2: edit a rule's words and/or decision. The user edits
   * BEFORE this is sent (DESIGN.md §7: "Show and allow editing the rule before
   * saving"). The store refuses empty words and surfaces the refusal through
   * its error path; the form renders that error.
   */
  onEditRule?: (id: string, input: { words?: string[]; decision?: 'always' | 'never' }) => void;
  /** Stage 2d fix item 2: delete a rule. */
  onDeleteRule?: (id: string) => void;
  /**
   * Stage 2d fix item 3: run the doctor system checks. Returns an array of
   * check results. This is the SAME module the CLI uses, so the Settings page
   * and CLI share one implementation.
   */
  onRunDoctor?: () => Promise<Array<{ name: string; ok: boolean; detail: string; fix?: string }>>;
  /**
   * Stage 2g item 2: import a Konsole color scheme.
   * Reads the user's Konsole profile and colorscheme files, parses them,
   * and returns the theme in xterm format. Read-only, never writes to Konsole's files.
   */
  onImportKonsoleTheme?: () => Promise<{
    ok: boolean;
    theme?: Draft['terminalTheme'];
    message?: string;
  }>;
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
  /**
   * How long an approval request waits before it DEFERS, in seconds
   * (stage 2a gap 4). Blank means the core's own default — one hour since
   * stage 2g item 10 (DESIGN.md said five minutes). The floor is enforced by
   * the core's registry, so a short value here cannot produce a deadline
   * nobody can read.
   */
  approvalTimeoutSeconds: string;
  /**
   * Stage 2g item 2: the terminal theme settings. Includes font family, font
   * size, and color scheme. Undefined means the default theme.
   */
  terminalTheme?: {
    fontFamily: string;
    fontSize: number;
    colors: {
      background: string;
      foreground: string;
      cursor: string;
      selection: string;
      black: string;
      red: string;
      green: string;
      yellow: string;
      blue: string;
      magenta: string;
      cyan: string;
      white: string;
      brightBlack: string;
      brightRed: string;
      brightGreen: string;
      brightYellow: string;
      brightBlue: string;
      brightMagenta: string;
      brightCyan: string;
      brightWhite: string;
    };
  };
  /**
   * Stage 2g item 3: the global system prompt. Sent as the first message of
   * every model request.
   *
   * Fix pass item 2 — the three-way semantics:
   * - `undefined` (never saved): the form shows an EMPTY box, but the core
   *   sends the DEFAULT prompt (`DEFAULT_SYSTEM_PROMPT`) on every request;
   * - `''` (saved empty): the core sends NO global/system layer at all;
   * - non-empty: the core sends the saved value verbatim.
   */
  systemPrompt?: string;
  /**
   * Stage 3a item 6: the utility model's base URL. Blank means "no utility
   * model": background calls (chat titles) fall back to the chat's own model.
   */
  utilityBaseUrl: string;
  /**
   * Stage 3a item 6: the utility model's model id. Blank means "no utility
   * model" (the field is dropped by `draftToConfig` — an empty model id is the
   * absence of one, never a utility model of its own).
   */
  utilityModel: string;
  /**
   * Stage 3c item 6: the vision model's base URL. Blank means "no vision
   * model": images sent to a model without vision are refused with the
   * no-vision prompt (remove / send without / use vision model).
   */
  visionBaseUrl: string;
  /**
   * Stage 3c item 6: the vision model's model id. Blank means "no vision
   * model" (the field is dropped by `draftToConfig` — an empty model id is
   * the absence of one, never a vision model of its own).
   */
  visionModel: string;
  /**
   * Stage 3c item 3: the user-set maximum attachment size, in megabytes.
   * Blank (the default) means OFF: full resolution, no downscaling. A value
   * bounds what Kleio stores and sends; the server may limit image tokens
   * itself (said in the field's help text).
   */
  attachmentMaxMb: string;
  /**
   * Stage 3d item 5: the master on/off for loop detection. Default ON —
   * the checkbox starts checked; unchecking it writes
   * `loopDetectionEnabled: false`. Blank/untouched means "the user has not
   * said", which reads as the default (ON).
   */
  loopDetectionEnabled: boolean;
  /**
   * Stage 3d item 5: the hard cap on accumulated reasoning characters per
   * step. Blank (the default) means the core's own default (10 000). A value
   * bounds the reasoning stream; the detectors abort a step over the cap.
   */
  maxReasoningLength: string;
  /**
   * Stage 3d item 5: whether the reasoning stream uses looser thresholds
   * (the ≥ 12-character minimum unit). Default ON — reasoning legitimately
   * re-reads short phrases, so the tiny-unit detector would false-positive
   * on it without the looser rule.
   */
  looserReasoningThresholds: boolean;
  /**
   * Stage 3d item 5: the maximum output tokens per step. Blank (the default)
   * means the core's own default (4096). **PERSISTED BUT NOT YET ENFORCED**
   * (decision 047): the stream carries text deltas, not token counts, so a
   * character-based approximation would be dishonest. The field is saved so a
   * user's choice survives, but enforcement is deferred.
   */
  maxOutputTokens: string;
  /**
   * Stage 3d item 5: optional "retry once after a text loop with a small
   * temperature increase". Default OFF — a loop stop ends the turn; the user
   * must send a new message. **PERSISTED BUT NOT YET ENFORCED** (decision
   * 047): the turn loop does not support a second attempt with a modified
   * temperature yet. The field is saved so a user's choice survives, but the
   * retry is deferred.
   */
  retryAfterTextLoop: boolean;
  /**
   * Stage 4a item 2: "Save memories without asking". Off by default — a save
   * asks for approval like every mutating action; when on, the memory tool's
   * save action runs without an ask. Search, update and delete keep asking
   * (only the SAVE is covered).
   */
  memorySaveWithoutAsking: boolean;
  /**
   * Stage 4b item 2: "What should Kleio call you?" — the name the user wants
   * to be addressed by. Optional, one line, 40 characters at most. Blank (the
   * default) means no name: the request body and the chat UI are exactly as
   * they are now. NOT a memory: a setting, so it applies with memory off and
   * in temporary chats.
   */
  userName: string;
  /**
   * Fix pass item 3: whether the model's reasoning is preserved in the
   * history sent back to it, saved WITH the model. Default ON — the toggle
   * starts checked; unchecking it writes `preserveReasoning: false` for the
   * draft's model id. Saved only when the draft carries a model id (an empty
   * model is the absence of one, like every other field).
   */
  preserveReasoning: boolean;
  /**
   * Stage 3c item 6: whether this model sees images, saved WITH the model in
   * the same profile map. `'auto'` (the default) defers to the server's
   * detection; `'on'` sends images whatever the server reported; `'off'`
   * refuses them even when the server claims a vision modality.
   */
  vision: VisionSetting;
}

const EMPTY_DRAFT: Draft = {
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
  // Stage 3d item 5: loop detection defaults ON (the master switch starts
  // checked), the reasoning cap blank (the core's 10 000 default applies),
  // looser reasoning thresholds ON, the output cap blank (not enforced yet),
  // retry-after-text-loop OFF.
  loopDetectionEnabled: true,
  maxReasoningLength: '',
  looserReasoningThresholds: true,
  maxOutputTokens: '',
  retryAfterTextLoop: false,
  // Stage 4a item 2: the save-without-asking toggle defaults OFF (a save asks).
  memorySaveWithoutAsking: false,
  // Stage 4b item 2: no name by default (the field stays blank; the request
  // body and the UI are exactly as they are now).
  userName: '',
  // Fix pass item 3: the toggle defaults ON (checked).
  preserveReasoning: true,
  // Stage 3c item 6: the default defers to the server's detection.
  vision: 'auto',
};

/**
 * Stage 2g item 2: default terminal colors. These are the app's own colors
 * (from the CSS variables) mapped to the terminal theme format.
 */
function defaultTerminalColors() {
  return {
    background: '#14161a',
    foreground: '#e6e8ec',
    cursor: '#e6e8ec',
    selection: '#7aa2f7',
    black: '#14161a',
    red: '#f7768e',
    green: '#9ece6a',
    yellow: '#e0af68',
    blue: '#7aa2f7',
    magenta: '#bb9af7',
    cyan: '#7dcfff',
    white: '#e6e8ec',
    brightBlack: '#565f89',
    brightRed: '#f7768e',
    brightGreen: '#9ece6a',
    brightYellow: '#e0af68',
    brightBlue: '#7aa2f7',
    brightMagenta: '#bb9af7',
    brightCyan: '#7dcfff',
    brightWhite: '#ffffff',
  };
}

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
    approvalTimeoutSeconds:
      config.approvalTimeoutSeconds === undefined ? '' : String(config.approvalTimeoutSeconds),
    terminalTheme: config.terminalTheme,
    systemPrompt: config.systemPrompt,
    // Stage 3a item 6: the utility model's own address and model id. Absent
    // means "no utility model" — the two blank fields say so.
    utilityBaseUrl: config.utilityModel?.provider.baseUrl ?? '',
    utilityModel: config.utilityModel?.model ?? '',
    // Stage 3c item 6: the vision model's own address and model id. Absent
    // means "no vision model" — the two blank fields say so.
    visionBaseUrl: config.visionModel?.provider.baseUrl ?? '',
    visionModel: config.visionModel?.model ?? '',
    // Stage 3c item 3: the attachment cap. Blank means off (full resolution,
    // no downscaling) — the absence of a setting, never a value of its own.
    attachmentMaxMb: config.attachmentMaxMb === undefined ? '' : String(config.attachmentMaxMb),
    // Stage 3d item 5: the loop detection settings. Absent means "the user
    // has not said", which reads as the default: loop detection ON, the
    // reasoning cap blank (the core's 10 000 default), looser reasoning
    // thresholds ON, the output cap blank (not enforced yet), retry-after-
    // text-loop OFF.
    loopDetectionEnabled: config.loopDetectionEnabled !== false,
    maxReasoningLength:
      config.maxReasoningLength === undefined ? '' : String(config.maxReasoningLength),
    looserReasoningThresholds: config.looserReasoningThresholds !== false,
    maxOutputTokens: config.maxOutputTokens === undefined ? '' : String(config.maxOutputTokens),
    retryAfterTextLoop: config.retryAfterTextLoop === true,
    // Stage 4a item 2: the save-without-asking toggle. Absent means "the user
    // has not said", which reads as the default (OFF: a save asks).
    memorySaveWithoutAsking: config.memorySaveWithoutAsking === true,
    // Stage 4b item 2: the user's name. Absent or empty means no name.
    userName: config.userName ?? '',
    // Fix pass item 3: the per-model preserve-reasoning toggle. Absent means
    // "the user has not said", which reads as the default: ON (checked).
    preserveReasoning: config.modelProfiles?.[config.model]?.preserveReasoning !== false,
    // Stage 3c item 6: the per-model vision setting. Absent means "the user
    // has not said", which reads as AUTO — the detection decides.
    vision: config.modelProfiles?.[config.model]?.vision ?? 'auto',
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

/**
 * Stage 3c item 3: the attachment cap a typed field stands for. Blank,
 * non-numeric, non-integer or out-of-bounds values all mean the same thing:
 * OFF — no cap, full resolution, no downscaling. The cap is the ABSENCE of a
 * setting by default, so a junk field never installs one the schema would
 * refuse.
 */
export function parseAttachmentMaxMb(field: string): number | undefined {
  if (field.trim().length === 0) return undefined;
  const value = Number(field);
  return Number.isInteger(value) && value >= ATTACHMENT_MAX_MB_MIN && value <= ATTACHMENT_MAX_MB_MAX
    ? value
    : undefined;
}

/**
 * Stage 3d item 5: a whole positive integer a typed field stands for (the
 * reasoning and output caps). Blank, non-numeric, non-integer or non-positive
 * values all mean the same thing: "the user has not said" — the field is
 * dropped so the core's default applies. The caps are the ABSENCE of a
 * setting by default, so a junk field never installs one the schema would
 * refuse.
 */
export function parsePositiveInteger(field: string): number | undefined {
  if (field.trim().length === 0) return undefined;
  const value = Number(field);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * The fixed example shown under the Base URL field (stage 1.6 item 3). Verbatim:
 * the user gets one concrete shape to copy, not a list of guesses.
 */
export const BASE_URL_EXAMPLE = 'Example: http://localhost:8888/v1';

/**
 * What the form says beside the Base URL field (stage 1.6 item 3).
 *
 * The address is resolved in the CORE — the UI is not allowed to fetch
 * (DESIGN.md §3) — so the form only ever REPORTS what the probe found. When the
 * probe had to add or remove `/v1`, the resolved address is adopted into the
 * draft so that "Using <url>" is true of what Save would send; nothing is
 * persisted until the user presses Save.
 */
export interface BaseUrlPresentation {
  /** "Using <url>", or undefined while the typed address is the one in use. */
  status: string | undefined;
}

/**
 * The four honest connection states (pre-Part-2a fix). Extracted so the status
 * line's wording is testable without mounting the form, and so the component's
 * complexity stays inside the lint budget.
 */
export type ProbeStatus = 'unchecked' | 'checking' | 'reachable' | 'unreachable';

/** What the status line says, for each probe state. */
export interface ProbeLine {
  /** The text shown in the header's probe span. */
  text: string;
  /** The CSS class: ok (green), bad (red), or unknown (neutral). */
  className: 'probe-ok' | 'probe-bad' | 'probe-unknown';
}

/**
 * Describe the connection in words, distinguishing "not checked yet" from
 * "unreachable (reason)" — the bug this fix exists for was a status line that
 * claimed "not reached" for a connection nobody had ever probed.
 */
export function probePresentation(
  status: ProbeStatus,
  connectionState: ConnectionState | undefined,
): ProbeLine {
  switch (status) {
    case 'reachable':
      return { text: 'Server reachable', className: 'probe-ok' };
    case 'checking':
      return { text: 'Checking…', className: 'probe-unknown' };
    case 'unreachable':
      return connectionState?.probeTimedOut
        ? { text: 'Server is still processing a request', className: 'probe-bad' }
        : {
            text: `Server not reached: ${connectionState?.error ?? 'unknown reason'}`,
            className: 'probe-bad',
          };
    case 'unchecked':
      return { text: 'Connection not checked yet', className: 'probe-unknown' };
    default: {
      const exhaustive: never = status;
      return { text: `unknown probe status ${String(exhaustive)}`, className: 'probe-unknown' };
    }
  }
}

/**
 * Say which address the last probe actually answered at.
 *
 * `resolved` comes from the probe (`connectionState.resolvedBaseUrl`). It is
 * probe OUTPUT, never a user choice: the form shows it and adopts it into the
 * draft, and only Save turns it into a saved config.
 */
export function baseUrlPresentation(input: { resolved: string | undefined }): BaseUrlPresentation {
  const { resolved } = input;
  return {
    status: resolved === undefined || resolved.length === 0 ? undefined : `Using ${resolved}`,
  };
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
 * Item 2: the per-model profiles the form must PRESERVE, not replace.
 *
 * `draftToConfig` used to write `modelProfiles = { [model]: {...} }` — a fresh
 * object holding only the current model. Every other model's saved profile was
 * therefore erased by the next Save, and with it any flag on it (the
 * preserve-reasoning choice included). The form now carries the saved profiles
 * and merges the draft's model INTO them, so other models and their flags
 * survive.
 *
 * Undefined until the form has read a config; set on mount and whenever the
 * `config` prop changes identity (the caller hands over a new object after a
 * save or a restart), which is what makes "changing the model shows that
 * model's saved values" work without clobbering the rest.
 */
export function mergeModelProfiles(
  existing: Record<string, Record<string, unknown>> | undefined,
  model: string,
  profile: Record<string, unknown> | undefined,
): Record<string, Record<string, unknown>> | undefined {
  const merged: Record<string, Record<string, unknown>> = { ...existing };
  if (model.length > 0 && profile !== undefined) {
    merged[model] = { ...merged[model], ...profile };
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * Build a config from the draft, dropping anything left blank so the server
 * default applies (STAGE-1.md: "Blank settings are not sent"). The API key is
 * NOT here — it lives in the keyring and is delivered out-of-band.
 *
 * `profiles` (item 2) is the saved profile map the form is editing. The draft's
 * model's profile is MERGED into it, never written over it: other models and
 * their flags survive the save.
 */
export function draftToConfig(
  draft: Draft,
  profiles?: Record<string, Record<string, unknown>>,
): ConnectionConfig {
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

  // Approval deadline (stage 2a gap 4): the same rule. Blank means the core's
  // one-hour default (stage 2g item 10); a value outside the protocol's bounds
  // is dropped rather than sent, so a typo cannot install a deadline the core
  // would refuse.
  const approvalTimeoutSeconds = Number(draft.approvalTimeoutSeconds);
  if (
    draft.approvalTimeoutSeconds.trim().length > 0 &&
    Number.isInteger(approvalTimeoutSeconds) &&
    approvalTimeoutSeconds >= APPROVAL_TIMEOUT_MIN_SECONDS &&
    approvalTimeoutSeconds <= APPROVAL_TIMEOUT_MAX_SECONDS
  ) {
    config.approvalTimeoutSeconds = approvalTimeoutSeconds;
  }

  // Fix pass item 2: the global system prompt. The draft's undefined means
  // "never touched" — leave the field ABSENT so the core sends the default.
  // Anything the user typed (including an empty string) is saved EXACTLY as
  // typed: '' means "saved empty" (the core sends no layer), non-empty means
  // the verbatim value.
  if (draft.systemPrompt !== undefined) {
    config.systemPrompt = draft.systemPrompt;
  }

  // Stage 3a item 6: the utility model. A utility model is provider + model,
  // both required when present; a blank field is the ABSENCE of one, so it is
  // dropped here (the same rule the schema enforces) and background calls
  // fall back to the chat's own model.
  const utilityModel = draft.utilityModel.trim();
  const utilityBaseUrl = draft.utilityBaseUrl.trim();
  if (utilityModel.length > 0 && utilityBaseUrl.length > 0) {
    config.utilityModel = {
      provider: {
        id: 'utility',
        name: 'Utility model',
        type: 'openai-compatible',
        baseUrl: utilityBaseUrl,
      },
      model: utilityModel,
    };
  }

  // Stage 3c item 6: the vision model. Same rule as the utility model —
  // provider + model, both required when present; a blank field is the
  // ABSENCE of one, so it is dropped here and the no-vision prompt offers
  // only remove / send-without.
  const visionModel = draft.visionModel.trim();
  const visionBaseUrl = draft.visionBaseUrl.trim();
  if (visionModel.length > 0 && visionBaseUrl.length > 0) {
    config.visionModel = {
      provider: {
        id: 'vision',
        name: 'Vision model',
        type: 'openai-compatible',
        baseUrl: visionBaseUrl,
      },
      model: visionModel,
    };
  }

  // Stage 3c item 3: the attachment cap. Blank (or junk) means OFF — the
  // field is dropped, so the config carries no cap and images are stored and
  // sent at full resolution. The server may limit image tokens itself.
  const attachmentMaxMb = parseAttachmentMaxMb(draft.attachmentMaxMb);
  if (attachmentMaxMb !== undefined) {
    config.attachmentMaxMb = attachmentMaxMb;
  }

  // Stage 3d item 5: the loop detection settings. The master switch is
  // written EXPLICITLY (true or false) so a saved choice always round-trips;
  // the default (ON) is the only value the core reads absence as. The two
  // caps are whole positive integers inside the schema's bounds; blank or
  // junk means "the user has not said" and the field is dropped so the core's
  // default applies. The looser-reasoning toggle is written EXPLICITLY like
  // the master switch. The output cap and retry-after-text-loop are PERSISTED
  // BUT NOT YET ENFORCED (decision 047): the fields are saved so a user's
  // choice survives, but the detectors do not read them yet.
  config.loopDetectionEnabled = draft.loopDetectionEnabled;
  const maxReasoningLength = parsePositiveInteger(draft.maxReasoningLength);
  if (maxReasoningLength !== undefined) {
    config.maxReasoningLength = maxReasoningLength;
  }
  config.looserReasoningThresholds = draft.looserReasoningThresholds;
  const maxOutputTokens = parsePositiveInteger(draft.maxOutputTokens);
  if (maxOutputTokens !== undefined) {
    config.maxOutputTokens = maxOutputTokens;
  }
  config.retryAfterTextLoop = draft.retryAfterTextLoop;

  // Stage 4a item 2: the save-without-asking toggle. Written EXPLICITLY (true
  // or false) so a saved choice always round-trips; the default (OFF) is the
  // only value the core reads absence as.
  config.memorySaveWithoutAsking = draft.memorySaveWithoutAsking;

  // Stage 4b item 2: "What should Kleio call you?". One line, 40 characters
  // at most, trimmed; blank means NO name — the field is dropped (the request
  // body and the UI stay exactly as they are now). A value over the cap is
  // truncated to it rather than refused, so a Save never fails on a long name.
  const userName = draft.userName.trim().slice(0, USER_NAME_MAX_LENGTH);
  if (userName.length > 0) {
    config.userName = userName;
  }

  // Fix pass item 3, item 2: the per-model profiles, saved WITH the model. The
  // draft's model's profile is MERGED into the saved map, never written over
  // it: other models and their flags survive the save (the old code replaced
  // the whole map with a one-model object and erased everything else). The
  // flag is written EXPLICITLY (true or false) so a saved choice always
  // round-trips, and the toggle's default (ON) is the only value the core reads
  // absence as. A draft with no model id carries no profile of its own, and an
  // empty result stays ABSENT rather than an empty object.
  const modelId = draft.model.trim();
  const merged = mergeModelProfiles(profiles, modelId, {
    preserveReasoning: draft.preserveReasoning,
    // Stage 3c item 6: the vision setting rides the same profile, written
    // EXPLICITLY so the choice always round-trips. 'auto' is the default and
    // the absence of a setting, but writing it keeps the saved file honest
    // about what the user picked.
    vision: draft.vision,
  });
  if (merged !== undefined) {
    config.modelProfiles = merged as ConnectionConfig['modelProfiles'];
  }

  // Stage 2g item 2: the terminal theme. Undefined means the default theme.
  if (draft.terminalTheme !== undefined) {
    config.terminalTheme = draft.terminalTheme;
  }

  return config;
}

/**
 * Stage 2d fix item 2: split the edited rule words back into a word list.
 * Whitespace-separated, trimmed; an empty result means "nothing typed" and the
 * caller refuses the save (the store/schema refuses empty words too).
 */
function ruleWordsFromText(text: string): string[] {
  return text
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
}

/**
 * Fix pass item 1: the six sections the two-pane layout navigates between, in
 * nav order. One type so the nav list and the content pane cannot disagree.
 */
type SettingsSectionId =
  'connection' | 'models' | 'terminal' | 'system-prompt' | 'memory' | 'rules' | 'system-checks';

/** The nav entries as data: id, label. Rendered in this order, left to right. */
const SETTINGS_SECTIONS: ReadonlyArray<{ id: SettingsSectionId; label: string }> = [
  { id: 'connection', label: 'Connection' },
  { id: 'models', label: 'Models' },
  { id: 'terminal', label: 'Terminal' },
  { id: 'system-prompt', label: 'System Prompt' },
  { id: 'memory', label: 'Memory' },
  { id: 'rules', label: 'Rules' },
  { id: 'system-checks', label: 'System Checks' },
];

/**
 * Fix pass item 1: the Models section body — the existing utility model
 * section, labelled "Models" in the nav. Extracted from the component so its
 * cognitive complexity stays inside the lint budget; the markup and behaviour
 * are unchanged.
 */

/**
 * Stage 3c item 1: the capability badges the Settings Models section and the
 * chat header show for the selected model. Every flag is one of three honest
 * states:
 *
 * - `'on'`  — the server reports it (detection) or the user turned it on;
 * - `'off'` — the server reports it absent, or the user turned it off;
 * - `'unknown'` — NEITHER said anything (the honest default).
 *
 * Stage 3c item 6: vision is the one flag with a manual SETTING of its own
 * (Auto / On / Off), so its manual layer is three-state and the badge shows
 * the RESOLVED value — the setting when the user answered, the detection when
 * they left it on Auto, and `'unknown'` when neither said anything.
 */
export interface CapabilityBadge {
  label: string;
  value: 'on' | 'off' | 'unknown';
  /** What the badge says about where the answer came from. */
  source: 'detected' | 'manual' | 'unknown';
}

/**
 * The manual vision setting merged over the detection: the setting wins when
 * it is `'on'` or `'off'`, `'auto'` (or an absent setting) defers to the
 * detection, and nothing at all is the honest `'unknown'`.
 *
 * This is the display half of the core's `resolveCapabilities` merge; the two
 * are pinned against each other by the tests so the badge can never drift
 * from what the send path does.
 */
export function resolveVisionBadge(
  setting: VisionSetting | boolean | undefined,
  detected: boolean | undefined,
): CapabilityBadge {
  // A profile written before stage 3c item 6 carries a boolean; read it as the
  // same three states the setting uses.
  const answer: VisionSetting | undefined =
    setting === true ? 'on' : setting === false ? 'off' : setting;
  if (answer === 'on') return { label: 'Vision', value: 'on', source: 'manual' };
  if (answer === 'off') return { label: 'Vision', value: 'off', source: 'manual' };
  if (detected === true) return { label: 'Vision', value: 'on', source: 'detected' };
  if (detected === false) return { label: 'Vision', value: 'off', source: 'detected' };
  return { label: 'Vision', value: 'unknown', source: 'unknown' };
}

/**
 * Build the badge list from the probe's detection and the selected model's
 * saved profile. Exported for the tests; the component and the chat header
 * render it. `profile` is the SAVED profile for the model in use — the manual
 * layer — so a saved vision setting is what the badge reports.
 */
export function capabilityBadges(
  detected: DetectedCapabilities | undefined,
  profile: { vision?: VisionSetting | boolean; audioInput?: boolean } | undefined,
): CapabilityBadge[] {
  const one = (
    label: string,
    manual: boolean | undefined,
    detection: boolean | undefined,
  ): CapabilityBadge => {
    if (manual !== undefined) {
      return { label, value: manual ? 'on' : 'off', source: 'manual' };
    }
    if (detection !== undefined) {
      return { label, value: detection ? 'on' : 'off', source: 'detected' };
    }
    return { label, value: 'unknown', source: 'unknown' };
  };
  return [
    resolveVisionBadge(profile?.vision, detected?.vision),
    one('Audio input', profile?.audioInput, detected?.audioInput),
  ];
}

function ModelsSection({
  draft,
  setDraft,
  connectionState,
}: {
  draft: Draft;
  setDraft: React.Dispatch<React.SetStateAction<Draft>>;
  connectionState: ConnectionState | undefined;
}): React.ReactNode {
  // Stage 3c item 6: the badges report the RESOLVED value for the draft's
  // model — the saved manual setting merged over the server's detection.
  const badges = capabilityBadges(connectionState?.detectedCapabilities, {
    vision: draft.vision,
  });
  return (
    <div className="settings-form-fields" data-testid="settings-section-models">
      {/* Fix pass item 3: the per-model preserve-reasoning toggle, saved WITH
        the model. Default ON (checked); unchecking writes
        `preserveReasoning: false` for the draft's model id. */}
      <div className="settings-section" data-testid="preserve-reasoning-section">
        <h3>Preserve reasoning</h3>
        <p className="settings-hint">
          Keep this model's reasoning in the history sent back to it. The stored copy is always
          kept; this decides only whether it rides back to the model. On by default.
        </p>
        <div className="settings-field">
          <label htmlFor="preserve-reasoning">
            <input
              id="preserve-reasoning"
              data-testid="preserve-reasoning"
              type="checkbox"
              checked={draft.preserveReasoning}
              onChange={(event) => {
                setDraft({ ...draft, preserveReasoning: event.target.checked });
              }}
            />
            Preserve reasoning in history for this model
          </label>
        </div>
      </div>
      {/* Stage 3c item 6: the per-model VISION setting, beside the toggle. Three
        states because "the server said nothing" and "the user turned vision off
        for this model" are different answers; the badges below show the value
        this resolves to. */}
      <div className="settings-section" data-testid="vision-setting-section">
        <h3>Vision</h3>
        <p className="settings-hint">
          Whether this model sees images. Auto follows what the server reports; On sends images even
          when the server reported no vision; Off refuses them even when the server says the model
          can see. Saved with the model.
        </p>
        <div className="settings-field">
          <label htmlFor="vision-setting">Vision for this model</label>
          <select
            id="vision-setting"
            data-testid="vision-setting"
            value={draft.vision}
            onChange={(event) => {
              setDraft({ ...draft, vision: event.target.value as VisionSetting });
            }}
          >
            <option value="auto">Auto (follow the server)</option>
            <option value="on">On (always send images)</option>
            <option value="off">Off (never send images)</option>
          </select>
        </div>
      </div>
      {/* Stage 3a item 6: the utility model (small background calls: chat titles).
        Labeled as "Models" in the nav. */}
      <div className="settings-section" data-testid="utility-model-section">
        <h3>Utility model</h3>
        <p className="settings-hint">
          A small model for background calls like chat titles. Leave blank to use the chat's own
          model — background calls then use the main model.
        </p>
        <div className="settings-field">
          <label htmlFor="utility-base-url">Utility Base URL</label>
          <input
            id="utility-base-url"
            data-testid="utility-base-url"
            type="text"
            value={draft.utilityBaseUrl}
            onChange={(event) => {
              setDraft({
                ...draft,
                utilityBaseUrl: event.target.value,
              });
            }}
            placeholder="http://localhost:8888/v1"
          />
        </div>
        <div className="settings-field">
          <label htmlFor="utility-model">Utility Model</label>
          <input
            id="utility-model"
            data-testid="utility-model"
            type="text"
            value={draft.utilityModel}
            onChange={(event) => {
              setDraft({
                ...draft,
                utilityModel: event.target.value,
              });
            }}
            placeholder="utility-model"
          />
        </div>
      </div>
      {/* Stage 3c item 6: the vision model. When set, images sent to a model
        without vision are described through this model once (cached by hash
        and prompt) and the description rides as a labelled text part. */}
      <div className="settings-section" data-testid="vision-model-section">
        <h3>Vision model</h3>
        <p className="settings-hint">
          A model that can see images. When the chat's model has no vision, images are described
          through this model once and the description is inserted as text. Leave blank to get the
          no-vision prompt instead.
        </p>
        <div className="settings-field">
          <label htmlFor="vision-base-url">Vision Base URL</label>
          <input
            id="vision-base-url"
            data-testid="vision-base-url"
            type="text"
            value={draft.visionBaseUrl}
            onChange={(event) => {
              setDraft({
                ...draft,
                visionBaseUrl: event.target.value,
              });
            }}
            placeholder="http://localhost:8888/v1"
          />
        </div>
        <div className="settings-field">
          <label htmlFor="vision-model">Vision Model</label>
          <input
            id="vision-model"
            data-testid="vision-model"
            type="text"
            value={draft.visionModel}
            onChange={(event) => {
              setDraft({
                ...draft,
                visionModel: event.target.value,
              });
            }}
            placeholder="vision-model"
          />
        </div>
      </div>
      {/* Stage 3c item 3: the attachment cap. Off by default (blank = full
        resolution, no downscaling). The help text says the server may limit
        image tokens itself — the cap bounds Kleio's side only. */}
      <div className="settings-section" data-testid="attachment-cap-section">
        <h3>Image attachments</h3>
        <p className="settings-hint">
          Images are sent at full resolution by default — nothing is ever downscaled. Set a maximum
          size (in megabytes) to refuse larger images instead. Leave blank for no limit. Note: the
          server may limit image tokens itself, even when Kleio sends the full image.
        </p>
        <div className="settings-field">
          <label htmlFor="attachment-max-mb">Maximum image size (MB)</label>
          <input
            id="attachment-max-mb"
            data-testid="attachment-max-mb"
            type="text"
            inputMode="numeric"
            value={draft.attachmentMaxMb}
            onChange={(event) => {
              setDraft({
                ...draft,
                attachmentMaxMb: event.target.value,
              });
            }}
            placeholder="blank = full resolution, no downscaling"
          />
        </div>
      </div>
      {/* Stage 3d item 5: the loop detection settings. The master switch is
        ON by default (checked); unchecking it writes `loopDetectionEnabled:
        false`. The reasoning cap is blank by default (the core's 10 000
        default applies); a typed value bounds the reasoning stream. The
        looser-reasoning toggle is ON by default. The output cap and
        retry-after-text-loop are PERSISTED BUT NOT YET ENFORCED (decision
        047): the fields are saved so a user's choice survives, but the
        detectors do not read them yet. */}
      <div className="settings-section" data-testid="loop-detection-section">
        <h3>Loop detection</h3>
        <p className="settings-hint">
          Detect and stop a repeating reply or tool call. On by default. The reasoning cap bounds
          the reasoning stream; leave blank for the default (10 000 characters). Looser reasoning
          thresholds avoid false positives on legitimate short phrases.
        </p>
        <div className="settings-field">
          <label htmlFor="loop-detection-enabled">
            <input
              id="loop-detection-enabled"
              data-testid="loop-detection-enabled"
              type="checkbox"
              checked={draft.loopDetectionEnabled}
              onChange={(event) => {
                setDraft({ ...draft, loopDetectionEnabled: event.target.checked });
              }}
            />
            Detect repeating replies and tool calls
          </label>
        </div>
        <div className="settings-field">
          <label htmlFor="max-reasoning-length">Maximum reasoning length (characters)</label>
          <input
            id="max-reasoning-length"
            data-testid="max-reasoning-length"
            type="text"
            inputMode="numeric"
            value={draft.maxReasoningLength}
            onChange={(event) => {
              setDraft({ ...draft, maxReasoningLength: event.target.value });
            }}
            placeholder="blank = 10 000 (the default)"
          />
        </div>
        <div className="settings-field">
          <label htmlFor="looser-reasoning-thresholds">
            <input
              id="looser-reasoning-thresholds"
              data-testid="looser-reasoning-thresholds"
              type="checkbox"
              checked={draft.looserReasoningThresholds}
              onChange={(event) => {
                setDraft({ ...draft, looserReasoningThresholds: event.target.checked });
              }}
            />
            Use looser thresholds for reasoning (avoid false positives)
          </label>
        </div>
      </div>
      {/* Stage 3c item 1: the capability badges. Detection is best-effort —
        "unknown" is the honest state when neither the server nor a manual
        switch says anything, never a claim the model lacks the feature. */}
      <div className="settings-section" data-testid="capability-badges-section">
        <h3>Model capabilities</h3>
        <p className="settings-hint">
          What the server reports about the selected model. Unknown means the server said nothing; a
          feature that needs a missing flag will warn instead of failing.
        </p>
        <ul className="capability-badges" data-testid="capability-badges">
          {badges.map((badge) => (
            <li
              key={badge.label}
              className={`capability-badge capability-badge-${badge.value}`}
              data-testid={`capability-badge-${badge.label.toLowerCase().replace(/ /g, '-')}`}
              title={
                badge.source === 'detected'
                  ? 'Reported by the server'
                  : badge.source === 'manual'
                    ? 'Set manually'
                    : 'The server reported nothing'
              }
            >
              {badge.label}: {badge.value}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/**
 * Fix pass item 1: the Terminal section body — the existing terminal theme
 * settings. Extracted from the component for the same reason as
 * `ModelsSection`; the markup and behaviour are unchanged.
 */
function TerminalSection({
  draft,
  setDraft,
  onImportKonsoleTheme,
  setMessage,
}: {
  draft: Draft;
  setDraft: React.Dispatch<React.SetStateAction<Draft>>;
  onImportKonsoleTheme: SettingsFormProps['onImportKonsoleTheme'];
  setMessage: (message: string) => void;
}): React.ReactNode {
  return (
    <div className="settings-form-fields" data-testid="settings-section-terminal">
      {/* Stage 2g item 2: Terminal theme settings. */}
      <div className="settings-section">
        <h3>Terminal</h3>
        <p className="settings-hint">
          Configure the terminal appearance. Default: app's own colors and monospace font.
        </p>
        <div className="settings-field">
          <label htmlFor="terminal-font-family">Font family</label>
          <input
            id="terminal-font-family"
            type="text"
            data-testid="terminal-font-family"
            value={draft.terminalTheme?.fontFamily ?? 'Monospace'}
            onChange={(event) => {
              const current = draft.terminalTheme ?? {
                fontFamily: 'Monospace',
                fontSize: 13,
                colors: defaultTerminalColors(),
              };
              setDraft({
                ...draft,
                terminalTheme: {
                  ...current,
                  fontFamily: event.target.value,
                },
              });
            }}
          />
        </div>
        <div className="settings-field">
          <label htmlFor="terminal-font-size">Font size</label>
          <input
            id="terminal-font-size"
            type="number"
            min={8}
            max={32}
            data-testid="terminal-font-size"
            value={draft.terminalTheme?.fontSize ?? 13}
            onChange={(event) => {
              const current = draft.terminalTheme ?? {
                fontFamily: 'Monospace',
                fontSize: 13,
                colors: defaultTerminalColors(),
              };
              setDraft({
                ...draft,
                terminalTheme: {
                  ...current,
                  fontSize: parseInt(event.target.value, 10) || 13,
                },
              });
            }}
          />
        </div>
        <div className="settings-field">
          <button
            type="button"
            data-testid="import-konsole-theme"
            onClick={async () => {
              if (!onImportKonsoleTheme) {
                setMessage('Konsole import is not available.');
                return;
              }
              const result = await onImportKonsoleTheme();
              if (result.ok && result.theme) {
                setDraft({
                  ...draft,
                  terminalTheme: result.theme,
                });
                setMessage('Imported Konsole theme.');
              } else {
                setMessage(result.message ?? 'Could not import Konsole theme.');
              }
            }}
          >
            Import from Konsole
          </button>
          <p className="settings-hint">
            Read your Konsole profile and color scheme, and apply them to the terminal.
          </p>
        </div>
      </div>
    </div>
  );
}

/**
 * Fix pass item 1: the System Prompt section body. Extracted from the
 * component for the same reason as `ModelsSection`; the markup and behaviour
 * are unchanged.
 */
function SystemPromptSection({
  draft,
  setDraft,
}: {
  draft: Draft;
  setDraft: React.Dispatch<React.SetStateAction<Draft>>;
}): React.ReactNode {
  return (
    <div className="settings-form-fields" data-testid="settings-section-system-prompt">
      {/* Stage 2g item 3: Global system prompt. */}
      <div className="settings-section">
        <h3>System Prompt</h3>
        <p className="settings-hint">
          The global system prompt sent as the first message of every model request. Character cards
          add their own system prompt on top of this. Subagents inherit it.
        </p>
        <div className="settings-field">
          <textarea
            id="system-prompt"
            className="settings-system-prompt"
            data-testid="system-prompt"
            value={draft.systemPrompt ?? ''}
            onChange={(event) => {
              setDraft({
                ...draft,
                systemPrompt: event.target.value,
              });
            }}
            rows={12}
            placeholder="Enter the global system prompt..."
          />
        </div>
        {/* Stage 4b item 2: "What should Kleio call you?" — optional, one
            line, 40 characters at most. Blank means no name: the request body
            and the chat UI stay exactly as they are now. NOT a memory: it
            applies with memory off and in temporary chats. */}
        <div className="settings-field">
          <label htmlFor="user-name">What should Kleio call you?</label>
          <input
            id="user-name"
            type="text"
            data-testid="user-name"
            value={draft.userName}
            maxLength={USER_NAME_MAX_LENGTH}
            onChange={(event) => {
              setDraft({
                ...draft,
                userName: event.target.value,
              });
            }}
            placeholder="Optional — a name, up to 40 characters"
          />
          <p className="settings-hint" data-testid="user-name-hint">
            When set, one short system line tells the model to use this name and the chat shows it
            instead of "You". Not a memory — it applies with memory off and in temporary chats.
          </p>
        </div>
        <div className="settings-field">
          <button
            type="button"
            data-testid="reset-system-prompt"
            onClick={() => {
              setDraft({
                ...draft,
                systemPrompt: DEFAULT_SYSTEM_PROMPT,
              });
            }}
          >
            Reset to default
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Fix pass item 1: the Rules section body. Extracted from the component for
 * the same reason as `ModelsSection`; the markup and behaviour are unchanged.
 */
function RulesSection({
  rules,
  editingRuleId,
  editWords,
  editDecision,
  setEditWords,
  setEditDecision,
  startEditRule,
  cancelEditRule,
  saveEditRule,
  onDeleteRule,
}: {
  rules: RuleUi[];
  editingRuleId: string | undefined;
  editWords: string;
  editDecision: 'always' | 'never';
  setEditWords: (words: string) => void;
  setEditDecision: (decision: 'always' | 'never') => void;
  startEditRule: (rule: RuleUi) => void;
  cancelEditRule: () => void;
  saveEditRule: () => void;
  onDeleteRule: SettingsFormProps['onDeleteRule'];
}): React.ReactNode {
  return (
    <div className="settings-form-fields" data-testid="settings-section-rules">
      {/* Stage 2d fix item 2: the Rules section — every stored Always/Never
        rule with its tool, words and decision, editable and deletable.
        USER-ONLY: every mutation is a create-rule/edit-rule/delete-rule
        command through the store; no tool or agent path can reach these
        (the protocol shapes are commands, and no tool definition carries
        a rule field). */}
      <div className="settings-section" data-testid="rules-section">
        <h3>Rules</h3>
        <p className="settings-hint">
          Commands the agent may run without asking (Always) or that are always blocked (Never).
          Rules are compared word-wise; a broad prefix (sudo, bash, python…) is warned about.
        </p>
        {rules.length === 0 ? (
          <p className="settings-hint" data-testid="rules-empty">
            No rules yet.
          </p>
        ) : (
          <ul className="rules-list" data-testid="rules-list">
            {rules.map((rule) => (
              <li key={rule.id} className="rule-row" data-testid={`rule-row-${rule.id}`}>
                <span className="rule-tool">{rule.tool}</span>
                <span className="rule-words">{rule.words.join(' ')}</span>
                <span className={`rule-decision rule-${rule.decision}`}>
                  {rule.decision === 'always' ? 'Always' : 'Never'}
                </span>
                {isBroadPrefixRule(rule.words) && (
                  <span className="rule-broad-warning" data-testid={`rule-warning-${rule.id}`}>
                    Broad prefix: this rule covers a broad command (sudo, bash, sh, python, env and
                    friends) — it will allow many commands.
                  </span>
                )}
                {editingRuleId === rule.id ? (
                  <div className="rule-editor" data-testid={`rule-editor-${rule.id}`}>
                    <label htmlFor={`rule-words-${rule.id}`}>Words:</label>
                    <input
                      id={`rule-words-${rule.id}`}
                      value={editWords}
                      onChange={(event) => setEditWords(event.target.value)}
                      placeholder="e.g. pacman -Syu"
                    />
                    <div className="rule-editor-decision">
                      <label>
                        <input
                          type="radio"
                          name={`rule-decision-${rule.id}`}
                          checked={editDecision === 'always'}
                          onChange={() => setEditDecision('always')}
                        />
                        Always (run without asking)
                      </label>
                      <label>
                        <input
                          type="radio"
                          name={`rule-decision-${rule.id}`}
                          checked={editDecision === 'never'}
                          onChange={() => setEditDecision('never')}
                        />
                        Never (block this command)
                      </label>
                    </div>
                    {isBroadPrefixRule(ruleWordsFromText(editWords)) && (
                      <p className="rule-editor-warning" data-testid="rule-editor-warning">
                        This rule covers a broad command (sudo, bash, sh, python, env and friends) —
                        it will allow many commands. Make sure you mean it.
                      </p>
                    )}
                    <div className="rule-editor-buttons">
                      <button
                        type="button"
                        data-testid={`rule-save-${rule.id}`}
                        onClick={saveEditRule}
                      >
                        Save rule
                      </button>
                      <button type="button" onClick={cancelEditRule}>
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="rule-row-buttons">
                    <button
                      type="button"
                      data-testid={`rule-edit-${rule.id}`}
                      onClick={() => startEditRule(rule)}
                    >
                      Edit
                    </button>
                    {onDeleteRule && (
                      <button
                        type="button"
                        data-testid={`rule-delete-${rule.id}`}
                        onClick={() => onDeleteRule(rule.id)}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/**
 * Fix pass item 1: the System Checks section body. Extracted from the
 * component for the same reason as `ModelsSection`; the markup and behaviour
 * are unchanged.
 */
function SystemChecksSection({
  doctorResults,
  runDoctor,
}: {
  doctorResults: Array<{ name: string; ok: boolean; detail: string; fix?: string }> | undefined;
  runDoctor: () => void;
}): React.ReactNode {
  return (
    <div className="settings-form-fields" data-testid="settings-section-system-checks">
      {/* Stage 2d item 3: System checks (doctor) — read-only, never installs. */}
      <div className="settings-section">
        <h3>System Checks</h3>
        <p className="settings-hint">
          Read-only checks for the Kleio runtime environment. Never installs anything.
        </p>
        <button type="button" onClick={runDoctor}>
          Run System Checks
        </button>
        {doctorResults && (
          <div className="doctor-results" data-testid="doctor-results">
            {doctorResults.map((check) => (
              <div
                key={check.name}
                className={`doctor-check ${check.ok ? 'doctor-ok' : 'doctor-fail'}`}
              >
                <span className="doctor-status">{check.ok ? '✓' : '✗'}</span>
                <span className="doctor-name">{check.name}</span>
                <span className="doctor-detail">{check.detail}</span>
                {!check.ok && check.fix && <div className="doctor-fix">Fix: {check.fix}</div>}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function SettingsForm({
  config,
  models,
  detectedContextSize,
  connectionState,
  contextSizeDetectionFailed,
  probeStatus,
  hasApiKey,
  warning,
  onSave,
  onTest,
  onRefreshModels,
  onSetApiKey,
  onClearApiKey,
  rules,
  onLoadRules,
  onEditRule,
  onDeleteRule,
  onRunDoctor,
  onImportKonsoleTheme,
  onClose,
}: SettingsFormProps): React.ReactNode {
  const [keyDraft, setKeyDraft] = useState('');
  const [draft, setDraft] = useState<Draft>(() => toDraft(config));
  /**
   * Item 2: the saved profiles the form merges on Save. The latest config wins,
   * so a profile saved while the form was open is never lost; the seed is the
   * fallback for a caller that holds one config object across saves.
   */
  const profilesToMerge = config?.modelProfiles;
  /**
   * Item 2: change the selected model. The draft is rebuilt from the SAVED
   * profiles so the newly selected model's saved values are what the form shows
   * — the preserve-reasoning toggle and the vision setting included — instead
   * of carrying over the previous model's answers. Other models' profiles are
   * untouched: they ride in the saved map and are merged on Save.
   */
  const selectModel = (model: string): void => {
    setDraft((previous) => ({
      ...previous,
      model,
      preserveReasoning: profilesToMerge?.[model]?.preserveReasoning !== false,
      // Stage 3c item 6: the same rule for the vision setting — absent reads
      // as AUTO, the setting the form shows for a model that has not answered.
      vision: profilesToMerge?.[model]?.vision ?? 'auto',
    }));
  };
  /**
   * A new config identity (a save, a restart) rebuilds the draft from it. Done in
   * an effect so the render below never writes state, which keeps the component
   * inside the cognitive-complexity budget. The profiles themselves are read from
   * the current config at Save time, so nothing needs seeding for them.
   */
  useEffect(() => {
    setDraft(toDraft(config));
  }, [config]);
  const [message, setMessage] = useState<string | undefined>(undefined);
  /**
   * The currently selected section in the settings form.
   * Default is 'connection' so the form opens to the Base URL field.
   */
  const [activeSection, setActiveSection] = useState<SettingsSectionId>('connection');
  /**
   * The address the field held when the last probe was SENT (stage 1.6 item 3).
   * A probe result is adopted into the field only while the field still holds
   * that address, so a resolution from an older probe can never overwrite what
   * the user has typed since.
   */
  const [testedFor, setTestedFor] = useState<string | undefined>(undefined);
  /**
   * The resolution the last probe reported: the address it answered at, when
   * that differs from the one it was sent. Undefined means "nothing resolved" —
   * either no probe yet, or a probe whose address is the one in use, which must
   * NOT produce a "Using …" line.
   *
   * Kept in a ref, not state, because adopting a resolution into the field is
   * itself an edit: a state value would be read back through the guard below in
   * the very render it produced, and clearing the stamp on that edit (which is
   * what makes a user's later typing retire a stale probe) would make the line
   * disappear the moment it appeared. The ref records the probe's answer once;
   * it is not cleared by editing, only by the next "Test connection".
   */
  const resolution = useRef<string | undefined>(undefined);
  /**
   * The resolution to SHOW, as state, so the render after adoption is the one
   * that paints it. Copied from the ref by the adoption effect below.
   */
  const [shownResolution, setShownResolution] = useState<string | undefined>(undefined);
  /** The probe whose answer is already recorded, so one result is adopted once. */
  const adopted = useRef<string | undefined>(undefined);

  /** Stage 2d item 3: doctor results (read-only system checks). */
  const [doctorResults, setDoctorResults] = useState<
    Array<{ name: string; ok: boolean; detail: string; fix?: string }> | undefined
  >(undefined);

  /**
   * Run the read-only system checks (stage 2d item 3) via IPC. Extracted so
   * the component's cognitive complexity stays inside the lint budget (fix
   * pass item 1): the two-pane layout added branches the component no longer
   * needs to carry inline.
   */
  const runDoctor = (): void => {
    if (!onRunDoctor) {
      setDoctorResults([]);
      return;
    }
    void onRunDoctor().then(setDoctorResults);
  };

  /**
   * Stage 2d fix item 2: load the rules when the section mounts, exactly like
   * the probe on open — held in a ref so the effect fires once and never
   * re-fires when the caller passes a new callback identity, while still
   * calling the LATEST callback. The store sets `state.rules` from the
   * `list-rules` result; this only asks it to. An empty result is the honest
   * "no rules yet" state, not an error.
   */
  const loadRulesRef = useRef(onLoadRules);
  loadRulesRef.current = onLoadRules;
  useEffect(() => {
    loadRulesRef.current?.();
  }, []);

  /**
   * Stage 2d fix item 2: the rule being edited, or undefined when no row is
   * open. Editing is per rule: the row's own words and decision are shown in
   * the row's editor, so one draft at a time keeps the surface small.
   */
  const [editingRuleId, setEditingRuleId] = useState<string | undefined>(undefined);
  const [editWords, setEditWords] = useState('');
  const [editDecision, setEditDecision] = useState<'always' | 'never'>('always');

  /** Open a rule's editor with its CURRENT words and decision pre-filled. */
  const startEditRule = (rule: RuleUi): void => {
    setEditingRuleId(rule.id);
    setEditWords(rule.words.join(' '));
    setEditDecision(rule.decision);
  };

  /** Close the editor without saving. */
  const cancelEditRule = (): void => {
    setEditingRuleId(undefined);
  };

  /**
   * Save the edited rule. Empty words are refused HERE, not sent: an empty
   * rule would match everything, and the store/schema refuses them anyway —
   * refusing locally just means the user sees why without a round trip.
   * Anything else the core refuses (an unknown id, a duplicate) arrives as a
   * failed command result, which the store records in `state.error` and the
   * chat's error banner shows — the store's existing error path, rendered
   * honestly.
   */
  const saveEditRule = (): void => {
    if (editingRuleId === undefined || onEditRule === undefined) return;
    const words = ruleWordsFromText(editWords);
    if (words.length === 0) return;
    onEditRule(editingRuleId, { words, decision: editDecision });
    setEditingRuleId(undefined);
  };

  // No effect fills the context-size field from the probe. That was the bug:
  // a stale persisted value counted as "typed" and beat the real server for
  // ever. The field holds ONLY what the user typed, and the detected value is
  // shown beside it (below) through `effectiveContextSize`.

  // Stage 4 follow-up item 3: the store probes the saved connection on load
  // and on chat open, and the core probes in the background at startup, so
  // the form no longer re-probes on mount (it would only duplicate the
  // store's probe). The old mount effect and its `onProbeSaved` prop are
  // gone with it.

  const set = (field: keyof Draft, value: string): void => {
    // Typing a new address retires any earlier probe result: it described the
    // address that is no longer in the field (stage 1.6 item 3). The stamp is
    // cleared so a late answer from that probe is never adopted; the line that
    // is on screen is cleared with it, so nothing stale stays visible.
    if (field === 'baseUrl') {
      setTestedFor(undefined);
      setShownResolution(undefined);
    }
    setDraft((previous) => ({ ...previous, [field]: value }));
  };

  /**
   * What the last probe of the form's settings found (stage 1.6 item 1). The
   * existing `probe` / `probe-ok` / `probe-bad` presentation and the
   * `connectionState` fields carry all of it — `reachable`, `models`,
   * `detectedContextSize`, `contextSizeDetectionFailed`, `probeTimedOut`,
   * `error`, `resolvedBaseUrl` — so nothing new is invented here.
   */
  const probedModels = connectionState?.models ?? [];
  const probedModelCount = connectionState ? probedModels.length : undefined;

  /**
   * The address the last probe answered at, when that probe is the one about the
   * address in the field right now (stage 1.6 item 3).
   *
   * `testedFor` is what "Test connection" stamped when it sent the draft, so a
   * probe of an older draft can never put an address on screen for a field the
   * user has since edited. The core sets `resolvedBaseUrl` only when it had to
   * MOVE, so a probe that needed no resolution leaves `resolution` undefined and
   * the form says nothing — the absence of the field is the confirmation, not a
   * second copy of the address that would make "Using …" appear every time.
   *
   * This is how "persist the form that worked" is done without saving behind the
   * user's back (requirement 2): the field is corrected to the address that
   * answered and "Using <url>" says so, and NOTHING is written until Save. It is
   * deliberately NOT an auto-save — the user asked to test, not to persist, and
   * stage 1.6 item 1 exists to keep "Test connection" side-effect free.
   */
  const probeAddress = connectionState?.resolvedBaseUrl;
  const baseUrlInfo = baseUrlPresentation({ resolved: shownResolution });

  /**
   * Adopt the arriving probe's resolution: correct the field to the address that
   * answered and put "Using <url>" on screen, in one batched update.
   *
   * Two separate updates would be a bug: the first render after the probe lands
   * would show "Using <url>" while the field still held the old address, and the
   * second would fix the field — a flicker, and a Save in between would persist
   * the address that did NOT answer. One update makes the line and the field
   * tell the same story from the first paint.
   *
   * It is an effect, because the result arrives as a prop after this render;
   * writing state during a render would be a render loop. The guards make it run
   * once per probe result — `adopted` remembers what has already been taken in,
   * so a re-render of the same result is a no-op and the user's next edit is
   * never fought — and `testedFor` is the check that the probe is about the
   * address still in the field, so a result for an older draft is dropped rather
   * than applied to what the user has since typed.
   *
   * Nothing here persists (requirement 2 is decided at the Save button, below).
   */
  useEffect(() => {
    if (probeAddress === undefined) return;
    if (testedFor === undefined) return;
    if (adopted.current === probeAddress) return;
    if (draft.baseUrl.trim() !== testedFor) return;
    adopted.current = probeAddress;
    resolution.current = probeAddress;
    setShownResolution(probeAddress);
    setDraft((previous) => ({ ...previous, baseUrl: probeAddress }));
  }, [probeAddress, testedFor, draft.baseUrl]);

  const contextSize = contextSizePresentation({
    typed: parseContextSizeOverride(draft.contextSizeOverride),
    detected: detectedContextSize,
    detectionFailed: contextSizeDetectionFailed,
  });

  /** Pre-Part-2a fix: the honest status line, worded outside the component. */
  const probeLine = probePresentation(probeStatus, connectionState);

  /**
   * Pre-Part-2a fix: the saved model when the server's list does not contain
   * it (or the list is empty), so the dropdown can keep it selected and
   * visible instead of silently dropping what the user saved. `undefined`
   * means the list already contains it, or nothing is saved.
   */
  const missingSavedModel =
    draft.model.trim().length > 0 && !models.includes(draft.model.trim())
      ? draft.model.trim()
      : undefined;

  /**
   * The address is required before either action runs. Factored out so the two
   * handlers below carry one decision between them and the component's cognitive
   * complexity stays inside the lint budget.
   */
  const baseUrlMissing = (): boolean => {
    if (draft.baseUrl.trim().length === 0) {
      setMessage('Base URL is required.');
      return true;
    }
    return false;
  };

  const save = (): void => {
    if (baseUrlMissing()) return;
    // What is saved is what the field holds — which, after a successful test,
    // is the address that actually answered (requirement 2). No detected value
    // and no probe output is smuggled in: the address is the user's field, and
    // the context size follows decision 005's rule (manual only, never detected).
    //
    // Item 2: the saved profiles ride along, so the draft's model is MERGED into
    // them and every other model's saved profile survives the save.
    onSave(draftToConfig(draft, profilesToMerge));
    setMessage('Saved.');
  };

  /**
   * Test the connection against WHAT THE FORM HOLDS, not the saved settings
   * (stage 1.6 item 1). A typed key rides along for this probe only and is
   * cleared from the field afterwards, exactly as "Set key" does.
   *
   * The resolution itself happens in the CORE (requirement 3): the UI never
   * fetches, it only sends the draft and reads back what the probe found.
   */
  const test = (): void => {
    if (baseUrlMissing()) return;
    // Stamp which address this probe is about, and clear every trace of the last
    // one: nothing is shown and nothing is adopted until THIS probe's result
    // arrives, so a stale answer cannot be mistaken for its answer.
    setTestedFor(draft.baseUrl.trim());
    setShownResolution(undefined);
    resolution.current = undefined;
    adopted.current = undefined;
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
          {/* Pre-Part-2a fix: four honest states, worded by probePresentation
            so "not checked yet" can never masquerade as "not reached". */}
          <span className={`probe ${probeLine.className}`}>{probeLine.text}</span>
        </header>

        {/*
          The new two-pane layout: LEFT is a section navigation list, RIGHT is the
          selected section's content pane. The card scrolls ONLY the right content
          pane (not the whole card) so header/nav/footer stay put and are always
          hittable (stage 1.6 item 4 pattern). Scrolling happens INSIDE the content
          pane, resizing with the window, with a sensible max-width on the card.
        */}
        <div className="settings-layout">
          {/* LEFT: section navigation. The six entries come from SETTINGS_SECTIONS,
            so the nav and the content pane can never disagree about what exists. */}
          <nav className="settings-nav" data-testid="settings-nav" aria-label="Settings sections">
            {SETTINGS_SECTIONS.map(({ id, label }) => (
              <button
                key={id}
                type="button"
                className={`settings-nav-button ${
                  activeSection === id ? 'settings-nav-active' : ''
                }`}
                onClick={() => setActiveSection(id)}
                data-testid={`settings-nav-button-${id}`}
                data-section-id={id}
                aria-pressed={activeSection === id}
              >
                {label}
              </button>
            ))}
          </nav>

          {/* RIGHT: the selected section's content, scrolling inside the pane. */}
          <div className="settings-content" data-testid="settings-content">
            {activeSection === 'connection' && (
              <div className="settings-form-fields" data-testid="settings-section-connection">
                {/* Connection fields: kept exactly as they are now (same labels/order/markup).
                  Drivers depend on `.settings-form label:nth-of-type(1) input` being the Base URL
                  field inside the Connection section. */}
                <label>
                  Base URL
                  <input
                    data-testid="base-url"
                    value={draft.baseUrl}
                    onChange={(event) => set('baseUrl', event.target.value)}
                    placeholder="http://localhost:8888/v1"
                  />
                </label>
                {/* The address the probe actually answered at (stage 1.6 item 3). Shown
                  only when the core had to add or remove /v1; the resolution itself
                  happened in the core, never here — the UI does not fetch. */}
                {baseUrlInfo.status && <p className="settings-hint">{baseUrlInfo.status}</p>}
                <p className="settings-hint">{BASE_URL_EXAMPLE}</p>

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
                  {/* Pre-Part-2a fix: the saved model stays selected and visible even
                    when the server's list is empty or does not contain it. An option
                    is added for it, marked "not in the server's list", so nothing the
                    user saved is silently dropped from the dropdown. */}
                  <select
                    data-testid="model-select"
                    value={draft.model}
                    onChange={(event) => selectModel(event.target.value)}
                  >
                    <option value="">(pick a model)</option>
                    {models.map((model) => (
                      <option key={model} value={model}>
                        {model}
                      </option>
                    ))}
                    {missingSavedModel !== undefined && (
                      <option value={missingSavedModel}>
                        {`${missingSavedModel} (not in the server's list)`}
                      </option>
                    )}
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
                  How long the server may stay silent before a reply is treated as stalled. The
                  timer resets on every chunk, so a slow reply is not cut off. Between{' '}
                  {IDLE_TIMEOUT_MIN_SECONDS} and {IDLE_TIMEOUT_MAX_SECONDS} seconds.
                </p>

                <label>
                  Approval deadline (seconds)
                  {/* Stage 2a gap 4 / stage 2g item 10: the default is adjustable and
                    is now the core's one hour. Expiry still DEFERS and never denies,
                    and nothing here can approve anything — this only changes how long
                    the user gets. */}
                  <input
                    value={draft.approvalTimeoutSeconds}
                    onChange={(event) => set('approvalTimeoutSeconds', event.target.value)}
                    placeholder={`default: ${APPROVAL_TIMEOUT_DEFAULT_SECONDS}`}
                    inputMode="numeric"
                  />
                </label>
                <p className="settings-hint">
                  How long an approval request waits before it is deferred. Expiry never approves
                  and never denies anything — it only stops the request waiting. Between{' '}
                  {APPROVAL_TIMEOUT_MIN_SECONDS} and {APPROVAL_TIMEOUT_MAX_SECONDS} seconds.
                </p>

                {message && <p className="settings-message">{message}</p>}
              </div>
            )}

            {activeSection === 'models' && (
              <ModelsSection draft={draft} setDraft={setDraft} connectionState={connectionState} />
            )}

            {activeSection === 'terminal' && (
              <TerminalSection
                draft={draft}
                setDraft={setDraft}
                onImportKonsoleTheme={onImportKonsoleTheme}
                setMessage={setMessage}
              />
            )}

            {activeSection === 'system-prompt' && (
              <SystemPromptSection draft={draft} setDraft={setDraft} />
            )}

            {activeSection === 'memory' && (
              <div className="settings-form-fields" data-testid="settings-section-memory">
                {/* Stage 4a item 2: the memory settings. Off by default — a
                  save asks for approval like every mutating action. */}
                <div className="settings-section" data-testid="memory-section">
                  <h3>Memory</h3>
                  <p className="settings-hint">
                    The agent can search, save, update and delete memories. Saving asks for approval
                    by default; turn it off only if you trust the agent to save what you said.
                    Search, update and delete always ask.
                  </p>
                  <div className="settings-field">
                    <label htmlFor="memory-save-without-asking">
                      <input
                        id="memory-save-without-asking"
                        data-testid="memory-save-without-asking"
                        type="checkbox"
                        checked={draft.memorySaveWithoutAsking}
                        onChange={(event) => {
                          setDraft({
                            ...draft,
                            memorySaveWithoutAsking: event.target.checked,
                          });
                        }}
                      />
                      Save memories without asking
                    </label>
                  </div>
                </div>
              </div>
            )}

            {activeSection === 'rules' && (
              <RulesSection
                rules={rules}
                editingRuleId={editingRuleId}
                editWords={editWords}
                editDecision={editDecision}
                setEditWords={setEditWords}
                setEditDecision={setEditDecision}
                startEditRule={startEditRule}
                cancelEditRule={cancelEditRule}
                saveEditRule={saveEditRule}
                onDeleteRule={onDeleteRule}
              />
            )}

            {activeSection === 'system-checks' && (
              <SystemChecksSection doctorResults={doctorResults} runDoctor={runDoctor} />
            )}
          </div>
        </div>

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
