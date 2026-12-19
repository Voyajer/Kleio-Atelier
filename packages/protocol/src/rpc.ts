import './zod-env.js';

import { z } from 'zod';

import { connectionConfigSchema, connectionStateSchema } from './connection.js';
import { commandSchema } from './commands.js';
import { coreEventSchema } from './events.js';
import { chatMessageSchema } from './messages.js';

/**
 * Result envelopes. Commands are fire-and-forget for streaming (the reply arrives
 * as events); these are the synchronous answers to queries.
 */
export const okResultSchema = z.object({ ok: z.literal(true) });

export const settingsResultSchema = z.object({
  ok: z.literal(true),
  config: connectionConfigSchema,
  state: connectionStateSchema,
});

/**
 * The answer to `list-models`: the model ids, and nothing else.
 *
 * Stage 1.6 item 8 removed a `detectedContextSize` field that lived here. It was
 * dead — the only producer (`agent-service`'s `list-models` handler) returned
 * `{ok: true, models}`, and the detected size the UI reads comes from
 * `connectionStateSchema.detectedContextSize` on the connection STATE, a
 * different field on a different schema. A context size is probe output, so it
 * belongs on the state (decision 005), never on this result.
 */
/**
 * The answer to `list-models`: the model ids, and nothing else.
 *
 * Stage 1.6 item 8 removed a `detectedContextSize` field that lived here. It was
 * dead — the only producer (`agent-service`'s `list-models` handler) returned
 * `{ok: true, models}`, and the detected size the UI reads comes from
 * `connectionStateSchema.detectedContextSize` on the connection STATE, a
 * different field on a different schema. A context size is probe output, so it
 * belongs on the state (decision 005), never on this result.
 */
export const modelsResultSchema = z.object({
  ok: z.literal(true),
  models: z.array(z.string()),
});

export const stateResultSchema = z.object({
  ok: z.literal(true),
  history: z.array(chatMessageSchema),
  /** True while a turn is running, so the UI can show stop immediately. */
  running: z.boolean(),
  config: connectionConfigSchema,
  state: connectionStateSchema,
});

export const failureResultSchema = z.object({
  ok: z.literal(false),
  code: z.enum([
    'server-unreachable',
    'server-slow',
    'model-loading',
    'model-not-found',
    'unauthorized',
    'bad-request',
    'aborted',
    'invalid-command',
    'unknown',
  ]),
  message: z.string(),
});

/**
 * Zod unions parse left-to-right and STRIP keys that did not match, so a
 * `{ok: true, config, state}` result would be squeezed into `okResultSchema`
 * and the payload silently dropped (the UI then saw an empty result). Order
 * the schemas most-specific-first: the discriminating keys differ, so each
 * result shape still matches exactly one branch.
 */
export const commandResultSchema = z.union([
  stateResultSchema,
  settingsResultSchema,
  modelsResultSchema,
  okResultSchema,
  failureResultSchema,
]);

export type CommandResult = z.infer<typeof commandResultSchema>;
export type SettingsResult = z.infer<typeof settingsResultSchema>;
export type ModelsResult = z.infer<typeof modelsResultSchema>;
export type StateResult = z.infer<typeof stateResultSchema>;
export type FailureResult = z.infer<typeof failureResultSchema>;

/**
 * Wire format for one IPC round trip. Both sides validate with Zod, so a bad or
 * unknown command is rejected instead of crashing the core.
 */
export const rpcRequestSchema = z.object({
  id: z.number().int().nonnegative(),
  command: commandSchema,
});

export const rpcResponseSchema = z.object({
  id: z.number().int().nonnegative(),
  result: commandResultSchema,
});

export type RpcRequest = z.infer<typeof rpcRequestSchema>;
export type RpcResponse = z.infer<typeof rpcResponseSchema>;

/** Event envelope pushed from core to UI, independent of any request. */
export const eventEnvelopeSchema = z.object({
  event: coreEventSchema,
});

export type EventEnvelope = z.infer<typeof eventEnvelopeSchema>;
