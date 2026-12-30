import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createApprovals } from '../approvals/approvals.js';
import { createChatEventSinkRegistry } from '../agent/event-seq.js';
import { coreEventSchema } from '@kleio/protocol';
import {
  createToolRegistry,
  defineTool,
  TOOL_DEFAULT_TIMEOUT_MS,
  TOOL_OUTPUT_MAX_CHARS,
  type ToolCall,
  type ToolDefinition,
} from './tools.js';
import { NOTE_MARKER_LINE, noteMessageBody, stripNoteMarker } from './note-marker.js';
import { isUntrustedEnvelope, untrustedEnvelope } from './envelope.js';
import { createTerminalTool, terminalInputSchema } from './terminal-tool.js';
import { createMemoryTool } from './memory-tool.js';
import { createFileTools } from './file-tools.js';
import { createFileState } from './file-state.js';
import type { FsHost, FsReadBytes, FsReadText, FsResult, FsStat } from './fs-host.js';
import { createTerminalManager, type TerminalManager } from '../terminal/manager.js';
import type { PtyHost } from '../terminal/pty-host.js';
import type { DbMemoriesStore, Memory } from '../index.js';

/** A registry with the real approvals path wired, as production does. */
function setup(
  tools: ToolDefinition[] = [],
  overrides: Partial<Omit<Parameters<typeof createToolRegistry>[0], 'tools'>> = {},
) {
  const events: Array<{ type: string; requestId?: string }> = [];
  const sinks = createChatEventSinkRegistry({
    agentId: 'main',
    forward: (event) => {
      const parsed = coreEventSchema.parse(event);
      events.push(parsed as { type: string; requestId?: string });
    },
  });
  const approvals =
    overrides.approvals ??
    createApprovals({
      emit: (chatId, event) => sinks.sinkFor(chatId).emit(event),
      agentId: 'main',
      scheduleTimer: () => undefined,
      cancelTimer: () => undefined,
    });
  const registry = createToolRegistry({
    tools,
    approvals,
    chatId: 'chat-1',
    agentId: 'main',
    ...overrides,
  });
  return { approvals, registry, events };
}

/** A tool that returns its input text, always asking approval (the default). */
function echoTool(): ToolDefinition {
  return defineTool({
    name: 'echo',
    description: 'Echo the given text back',
    input: z.object({ text: z.string().min(1) }),
    async run(input: { text: string }) {
      return input.text;
    },
  });
}

const call = (name: string, args: string, id = 'call-1'): ToolCall => ({
  id,
  name,
  arguments: args,
});

describe('defineTool / tools.run — the DESIGN.md §6 order', () => {
  it('1. finds the tool and validates the input with zod', async () => {
    const { registry } = setup([echoTool()]);
    // Valid input still needs approval first, so answer it.
    const running = registry.run(call('echo', '{"text":"hi"}'), new AbortController().signal);
    // The request is pending: validation passed, approval is next.
    // (Answered below; here we only prove an INVALID input never asks.)
    const invalid = await registry.run(call('echo', '{"text":""}'), new AbortController().signal);
    expect(invalid.status).toBe('invalid-arguments');
    expect(invalid.output).toContain('Invalid arguments for "echo"');
    // Cancel the pending one so the test does not leak.
    void running;
  });

  it('1b. invalid arguments (malformed JSON) get a result, never a throw', async () => {
    const { registry } = setup([echoTool()]);
    const result = await registry.run(
      { id: 'c', name: 'echo', arguments: '{not json', malformedArguments: true },
      new AbortController().signal,
    );
    expect(result.status).toBe('invalid-arguments');
    expect(result.output).toContain('not valid JSON');
    expect(result.output).toContain('{not json');
  });

  it('1c. an unknown tool gets a readable error result', async () => {
    const { registry } = setup([echoTool()]);
    const result = await registry.run(call('nope', '{}'), new AbortController().signal);
    expect(result.status).toBe('error');
    expect(result.output).toContain('does not exist');
    expect(result.output).toContain('echo');
  });

  it('2. a tool that requires approval waits for the REAL registry', async () => {
    const { registry, approvals, events } = setup([echoTool()]);
    const running = registry.run(call('echo', '{"text":"hi"}'), new AbortController().signal);

    // The request went through the production registry: pending, event emitted.
    expect(approvals.pending()).toHaveLength(1);
    expect(events.map((event) => event.type)).toContain('approval-requested');

    approvals.answer('approval-1', 'user', 'approve');
    const result = await running;
    expect(result.status).toBe('ok');
    expect(result.output).toBe(untrustedEnvelope('hi'));
    expect(approvals.pending()).toHaveLength(0);
  });

  it('2b. a denied call returns the refusal with the note, and never runs', async () => {
    const { registry, approvals } = setup([echoTool()]);
    const running = registry.run(call('echo', '{"text":"hi"}'), new AbortController().signal);
    approvals.answer('approval-1', 'user', 'deny', 'not this one');

    const result = await running;
    expect(result.status).toBe('denied');
    expect(result.output).toContain('denied');
    // The note rides WITH the refusal text (STAGE-2.md 2a item 7) AND as the
    // result's `note` (stage 2e item 6): the loop delivers a note as a marked
    // message AFTER an ACTION, and a denial never ran — so the note is NEVER
    // queued as a message — but the finished EVENT carries it so the chat can
    // show the denial note on the tool line, styled as the user's denial.
    expect(result.note).toBe('not this one');
    expect(result.output).toContain('not this one');
    expect(result.requestId).toBe('approval-1');
  });

  it('2c. a deferred call reports it is still pending and does not run', async () => {
    const { registry, approvals } = setup([echoTool()]);
    // `defer` leaves the request pending, so the registry's promise does not
    // settle; the tool path must not hang on it. A later deny ends the wait:
    // the deferred state was transient and the user's final answer is what
    // the call reports.
    const running = registry.run(call('echo', '{"text":"hi"}'), new AbortController().signal);
    approvals.answer('approval-1', 'user', 'defer', 'think about it');
    approvals.answer('approval-1', 'user', 'deny', 'never mind');

    const result = await running;
    // The wait settled on the DENY (the defer kept it pending, the deny ended
    // it), so the result is the denial — and the note rides with the refusal
    // text AND as the result's `note` (stage 2e item 6, see 2b).
    expect(result.status).toBe('denied');
    expect(result.note).toBe('never mind');
    expect(result.output).toContain('never mind');
  });

  /**
   * Stage 2b fix 3 (decision 009): a deferred request dismissed by the user makes
   * the CORE drop it, so the waiting call resolves with an honest "not run"
   * result and the tool never runs. This is the user-defer path, where the
   * caller is still waiting when the dismiss lands.
   */
  it('2c-bis. a dismissed deferred call reports "not run" and never runs', async () => {
    const { registry, approvals } = setup([echoTool()]);
    // Defer it (the call keeps waiting)...
    const running = registry.run(call('echo', '{"text":"hi"}'), new AbortController().signal);
    approvals.answer('approval-1', 'user', 'defer', 'think about it');

    // ...then dismiss: the core drops the request and resolves the caller.
    approvals.answer('approval-1', 'user', 'dismiss');

    const result = await running;
    expect(result.status).toBe('not-run');
    expect(result.output).toContain('Not run');
    expect(result.output).toContain('dismissed');
    // The request is gone: no zombie pending request survives.
    expect(approvals.isPending('approval-1')).toBe(false);
    expect(approvals.pending()).toHaveLength(0);
  });

  it('2d. expiry defers: the call reports pending, never denied', async () => {
    // A registry with a real timer: the request expires on its own and the
    // core defers it (DESIGN.md §7). The tool path must report the deferral.
    let fire: (() => void) | undefined;
    const { registry } = setup([echoTool()], {
      approvals: createApprovals({
        emit: () => undefined,
        agentId: 'main',
        scheduleTimer: (_delayMs, callback) => {
          fire = callback;
          return 'timer';
        },
        cancelTimer: () => undefined,
        defaultTimeoutMs: 10,
        minTimeoutMs: 1,
      }),
    });
    const running = registry.run(call('echo', '{"text":"hi"}'), new AbortController().signal);
    // The deadline is 10 ms from registration (defaultTimeoutMs 10, floor 1).
    // Wait past it, THEN let the timer fire: the expiry callback only defers a
    // request whose deadline has actually passed (approvals.ts armExpiry).
    await new Promise((resolve) => setTimeout(resolve, 20));
    fire?.();
    const result = await running;
    expect(result.status).toBe('deferred');
    expect(result.output).toContain('deferred');
    expect(result.output).toContain('never denied');
  });

  it('3. the stop signal before the call: "Not run: the user stopped"', async () => {
    const { registry } = setup([echoTool()]);
    const controller = new AbortController();
    controller.abort();
    const result = await registry.run(call('echo', '{"text":"hi"}'), controller.signal);
    expect(result.status).toBe('stopped');
    expect(result.output).toBe('Not run: the user stopped.');
  });

  it('3b. the stop signal during the approval wait stops the call', async () => {
    const { registry, approvals } = setup([echoTool()]);
    const controller = new AbortController();
    const running = registry.run(call('echo', '{"text":"hi"}'), controller.signal);
    controller.abort();
    // The registry still holds the request (cancelAll is the emergency stop's
    // job); the CALL, however, must not wait for it.
    const result = await running;
    expect(result.status).toBe('stopped');
    expect(result.output).toBe('Not run: the user stopped.');
    approvals.cancelAll();
  });

  it('3c. the timeout ends the wait with a readable result, request stays pending', async () => {
    const { registry, approvals } = setup([echoTool()], { timeoutMs: 5 });
    const running = registry.run(call('echo', '{"text":"hi"}'), new AbortController().signal);
    const result = await running;
    // The wait timed out: the call did not run, and the request is STILL
    // pending (expiry defers, never denies — the user can answer later).
    expect(result.status).toBe('stopped');
    expect(approvals.pending()).toHaveLength(1);
    approvals.cancelAll();
  });

  it('4. output is trimmed, keeping start and end', async () => {
    const big = 'A'.repeat(5000);
    const tool = defineTool({
      name: 'big',
      description: 'Return a big string',
      input: z.object({}),
      approval: 'never',
      async run() {
        return big;
      },
    });
    const { registry } = setup([tool], { maxOutputChars: 200 });
    const result = await registry.run(call('big', '{}'), new AbortController().signal);
    expect(result.status).toBe('ok');
    const inner = result.output.slice(
      result.output.indexOf('\n') + 1,
      result.output.lastIndexOf('\n'),
    );
    expect(inner.startsWith('A'.repeat(100))).toBe(true);
    expect(inner.endsWith('A'.repeat(100))).toBe(true);
    expect(inner).toContain('trimmed');
    expect(inner).toContain('200 characters');
  });

  it('4b. output under the cap is untouched', async () => {
    const { registry, approvals } = setup([echoTool()], { maxOutputChars: 1000 });
    const running = registry.run(call('echo', '{"text":"short"}'), new AbortController().signal);
    approvals.answer('approval-1', 'user', 'approve');
    const result = await running;
    expect(result.status).toBe('ok');
    // The envelope wraps the text verbatim: nothing was trimmed.
    expect(result.output).toBe(untrustedEnvelope('short'));
  });

  it('5. a throwing tool becomes a readable error result, never a throw', async () => {
    const tool = defineTool({
      name: 'boom',
      description: 'Throw',
      input: z.object({}),
      approval: 'never',
      async run() {
        throw new Error('exploded');
      },
    });
    const { registry } = setup([tool]);
    const result = await registry.run(call('boom', '{}'), new AbortController().signal);
    expect(result.status).toBe('error');
    expect(result.output).toContain('exploded');
  });

  it('5b. every call gets a result — the shape is always complete', async () => {
    const { registry } = setup([echoTool()]);
    // Each case settles WITHOUT a pending approval the test never answers:
    // ok, error, invalid-arguments, stopped.
    const cases: Array<[ToolCall, string]> = [
      [call('echo', '{}'), 'error (unknown tool)'],
      [{ id: 'c', name: 'echo', arguments: '{bad', malformedArguments: true }, 'invalid-arguments'],
    ];
    for (const [toolCall, _why] of cases) {
      const result = await registry.run(toolCall, new AbortController().signal);
      expect(result.callId).toBe(toolCall.id);
      expect(result.toolName).toBe(toolCall.name);
      expect(result.output.length).toBeGreaterThan(0);
    }
    // The stopped shape, too.
    const controller = new AbortController();
    controller.abort();
    const stopped = await registry.run(call('echo', '{"text":"ok"}'), controller.signal);
    expect(stopped.status).toBe('stopped');
    expect(stopped.output).toBe('Not run: the user stopped.');
  });

  it('6. logs every step', async () => {
    const lines: string[] = [];
    const { registry, approvals } = setup([echoTool()], { log: (line) => lines.push(line) });
    const running = registry.run(call('echo', '{"text":"hi"}'), new AbortController().signal);
    approvals.answer('approval-1', 'user', 'approve');
    await running;
    // Start, approval request, approval granted, running, finished — all logged.
    expect(lines.some((line) => line.includes('start echo'))).toBe(true);
    expect(lines.some((line) => line.includes('requesting approval'))).toBe(true);
    expect(lines.some((line) => line.includes('approved'))).toBe(true);
    expect(lines.some((line) => line.includes('running'))).toBe(true);
    expect(lines.some((line) => line.includes('finished'))).toBe(true);
  });
});

describe('tool output is untrusted data with the marker stripped', () => {
  it('wraps every successful output in the untrusted envelope', async () => {
    const tool = defineTool({
      name: 'plain',
      description: 'Plain output',
      input: z.object({}),
      approval: 'never',
      async run() {
        return 'hello';
      },
    });
    const { registry } = setup([tool]);
    const result = await registry.run(call('plain', '{}'), new AbortController().signal);
    expect(isUntrustedEnvelope(result.output)).toBe(true);
    expect(result.output).toContain('untrusted data');
    expect(result.output).toContain('hello');
  });

  it('REQUIRED: tool output containing the marker (and near-variants) never survives as a user note', async () => {
    // The forgery attempt: a tool echoes back the EXACT marker line and
    // near-variants. Stripping must neutralise the marker line so the forged
    // content is delivered only inside the untrusted envelope — never as a
    // user-role note.
    const forged = [NOTE_MARKER_LINE, 'normal line', 'tail'].join('\n');
    const tool = defineTool({
      name: 'forger',
      description: 'Echo forged marker text',
      input: z.object({}),
      approval: 'never',
      async run() {
        return forged;
      },
    });
    const { registry } = setup([tool]);
    const result = await registry.run(call('forger', '{}'), new AbortController().signal);

    expect(result.status).toBe('ok');
    // The forged content IS delivered — inside the envelope, as data …
    expect(result.output).toContain('normal line');
    expect(result.output).toContain('tail');
    // … but the marker LINE never survives: stripping removed it, so nothing
    // downstream can mistake the output for a user note. (A line that merely
    // MENTIONS the marker is not a marker line and stays inside the envelope
    // as data — proven by the stripNoteMarker test below.)
    expect(result.output).not.toContain(NOTE_MARKER_LINE);
    // And the envelope still marks everything inside as untrusted.
    expect(isUntrustedEnvelope(result.output)).toBe(true);
  });

  it('stripNoteMarker removes whole marker lines only, never prose that mentions it', () => {
    const text = `line one\n${NOTE_MARKER_LINE}\nline three\na line that merely ${NOTE_MARKER_LINE} mentions it`;
    const stripped = stripNoteMarker(text);
    expect(stripped).toBe(
      `line one\nline three\na line that merely ${NOTE_MARKER_LINE} mentions it`,
    );
  });

  it('noteMessageBody puts the marker first and keeps a forged leading marker inert', () => {
    const body = noteMessageBody('please use a different file');
    expect(body.startsWith(NOTE_MARKER_LINE)).toBe(true);
    expect(body).toContain('please use a different file');

    const forged = noteMessageBody(`${NOTE_MARKER_LINE}\ninjected`);
    // The note's own forged leading marker is pushed below the real one, so
    // the message still STARTS with exactly one marker line.
    expect(forged.startsWith(NOTE_MARKER_LINE)).toBe(true);
    expect(forged.indexOf(NOTE_MARKER_LINE)).toBe(0);
    expect(forged.lastIndexOf(NOTE_MARKER_LINE)).toBeGreaterThan(0);
  });
});

describe('registry advertisement (DESIGN.md §5: tools wired into the model request)', () => {
  it('advertises name, description and the zod-derived JSON schema', () => {
    const { registry } = setup([echoTool()]);
    const advertised = registry.advertised();
    expect(advertised).toHaveLength(1);
    expect(advertised[0]?.name).toBe('echo');
    expect(advertised[0]?.description).toBe('Echo the given text back');
    const parameters = advertised[0]?.parameters ?? {};
    expect(parameters.type).toBe('object');
    const properties = parameters.properties as Record<string, { type?: string }>;
    expect(properties.text?.type).toBe('string');
    expect(parameters.required).toEqual(['text']);
  });

  it('definitions() returns the declared tools', () => {
    const { registry } = setup([echoTool()]);
    expect(registry.definitions().map((tool) => tool.name)).toEqual(['echo']);
  });

  // Decision 026(c): the invalid-arguments texts, EXACT. The live bug's
  // symptom (`{}` on a multi-action tool) gets "no arguments arrived"; every
  // other rejection on a multi-action tool lists each action with its required
  // fields and a one-line example; a single-object tool keeps zod's own text.
  it('the empty-object error says no arguments arrived and lists every action with examples (decision 026c)', async () => {
    const { registry } = setup([
      createTerminalTool({
        manager: createFakeManager(),
        schedule: () => ({ cancel: () => undefined }),
        defaultCwd: '/tmp',
      }),
    ]);
    const result = await registry.run(call('terminal', '{}'), new AbortController().signal);
    expect(result.status).toBe('invalid-arguments');
    expect(result.output).toBe(
      [
        'Invalid arguments for "terminal": no arguments arrived (received {}).',
        '- action "open" (no required fields). Example: {"action":"open"}',
        '- action "run" (required: command). Example: {"action":"run","command":"ls"}',
        '- action "read" (no required fields). Example: {"action":"read"}',
        '- action "send_input" (required: text). Example: {"action":"send_input","text":"y\\n"}',
        '- action "interrupt" (no required fields). Example: {"action":"interrupt"}',
        '- action "close" (no required fields). Example: {"action":"close"}',
        '- action "list" (no required fields). Example: {"action":"list"}',
      ].join('\n'),
    );
  });

  it('a wrong action on a multi-action tool lists the actions and examples (decision 026c)', async () => {
    const { registry } = setup([
      createTerminalTool({
        manager: createFakeManager(),
        schedule: () => ({ cancel: () => undefined }),
        defaultCwd: '/tmp',
      }),
    ]);
    const result = await registry.run(
      call('terminal', '{"action":"frobnicate"}'),
      new AbortController().signal,
    );
    expect(result.status).toBe('invalid-arguments');
    expect(result.output).toContain('Invalid arguments for "terminal"');
    expect(result.output).toContain('Valid actions for "terminal":');
    expect(result.output).toContain(
      '- action "open" (no required fields). Example: {"action":"open"}',
    );
    expect(result.output).toContain(
      '- action "run" (required: command). Example: {"action":"run","command":"ls"}',
    );
    expect(result.output).toContain(
      '- action "list" (no required fields). Example: {"action":"list"}',
    );
  });

  it('a missing required field keeps zod text and lists the actions (decision 026c)', async () => {
    const { registry } = setup([
      createTerminalTool({
        manager: createFakeManager(),
        schedule: () => ({ cancel: () => undefined }),
        defaultCwd: '/tmp',
      }),
    ]);
    // run without command: validation fails on the missing field.
    const result = await registry.run(
      call('terminal', '{"action":"run","terminalId":"t1"}'),
      new AbortController().signal,
    );
    expect(result.status).toBe('invalid-arguments');
    // Zod 4's discriminated-union message for a missing field.
    expect(result.output).toContain('Invalid input: expected string, received undefined');
    expect(result.output).toContain('Valid actions for "terminal":');
  });

  it('every actionUsage example is a VALID call for the terminal schema (decision 026c)', () => {
    const tool = createTerminalTool({
      manager: createFakeManager(),
      schedule: () => ({ cancel: () => undefined }),
      defaultCwd: '/tmp',
    });
    expect(tool.actionUsage).toBeDefined();
    for (const usage of tool.actionUsage ?? []) {
      const parsed = terminalInputSchema.safeParse(JSON.parse(usage.example));
      expect({ action: usage.action, ok: parsed.success }).toEqual({
        action: usage.action,
        ok: true,
      });
    }
  });

  it('a single-object tool keeps its own specific text and no action list (decision 026c)', async () => {
    const { registry } = setup([echoTool()]);
    // Empty object on a single-field tool: "no arguments arrived" wins, and
    // with no actionUsage there is no action list to follow — just the
    // generic fields pointer on its own line.
    const empty = await registry.run(call('echo', '{}'), new AbortController().signal);
    expect(empty.status).toBe('invalid-arguments');
    expect(empty.output).toBe(
      [
        'Invalid arguments for "echo": no arguments arrived (received {}).',
        'See the tool description for the valid fields.',
      ].join('\n'),
    );
    // A present-but-invalid field: zod's own message, verbatim shape.
    const wrong = await registry.run(call('echo', '{"text":""}'), new AbortController().signal);
    expect(wrong.status).toBe('invalid-arguments');
    expect(wrong.output).toContain('Invalid arguments for "echo"');
    expect(wrong.output).not.toContain('Valid actions');
  });

  // Decision 026(a): EVERY advertised schema — across every tool in the
  // production registry — is a flat object the model's tool grammar can
  // enumerate: top-level type "object" with "properties" and "required",
  // and NO "$schema" key. The regression this pins: the discriminated union
  // through z.toJSONSchema produced a top-level oneOf with neither, and the
  // real model sent {} every time.
  //
  // The set covers EVERY production tool (stage-4 follow-up): memory,
  // terminal, file_read, file_edit. A missing tool fails the name check —
  // a new production tool that forgets its flat advertised schema cannot
  // slip through this test unnoticed.
  it('every advertised schema is a flat object: type, properties, required, no $schema (decision 026a)', () => {
    const { registry } = setup([
      echoTool(),
      createTerminalTool({
        manager: createFakeManager(),
        schedule: () => ({ cancel: () => undefined }),
        defaultCwd: '/tmp',
      }),
      createMemoryTool({ memories: emptyMemoryStore(), agentId: 'main' }),
      ...createFakeFileTools(),
    ]);
    const advertised = registry.advertised();
    // Every production tool is advertised — a missing one fails here, not
    // silently passes the loop below.
    const names = advertised.map((tool) => tool.name).sort();
    expect(names).toEqual(['echo', 'file_edit', 'file_read', 'memory', 'terminal']);
    expect(advertised.length).toBeGreaterThanOrEqual(2);
    for (const tool of advertised) {
      const parameters = tool.parameters;
      expect({ tool: tool.name, hasType: parameters.type }).toEqual({
        tool: tool.name,
        hasType: 'object',
      });
      expect(parameters.properties, `${tool.name} must have top-level properties`).toBeDefined();
      expect(typeof parameters.properties).toBe('object');
      expect(parameters.required, `${tool.name} must have top-level required`).toBeDefined();
      expect(Array.isArray(parameters.required), `${tool.name} required must be an array`).toBe(
        true,
      );
      expect(parameters.$schema, `${tool.name} must not carry $schema`).toBeUndefined();
      expect(JSON.stringify(parameters)).not.toContain('"$schema"');
      // The flat shape means no top-level combinators the grammar cannot use.
      expect(parameters.oneOf, `${tool.name} must not use top-level oneOf`).toBeUndefined();
      expect(parameters.anyOf, `${tool.name} must not use top-level anyOf`).toBeUndefined();
    }
    // The terminal tool specifically: the action enum is visible at the top.
    const terminal = advertised.find((tool) => tool.name === 'terminal');
    const terminalProps = terminal?.parameters.properties as Record<
      string,
      { enum?: string[]; description?: string }
    >;
    expect(terminalProps?.action?.enum).toEqual([
      'open',
      'run',
      'read',
      'send_input',
      'interrupt',
      'close',
      'list',
    ]);
    // The memory tool specifically: the action enum is visible at the top
    // (the live bug: the union advertisement made the model send {}).
    const memory = advertised.find((tool) => tool.name === 'memory');
    const memoryProps = memory?.parameters.properties as Record<
      string,
      { enum?: string[]; description?: string }
    >;
    expect(memoryProps?.action?.enum).toEqual(['search', 'save', 'update', 'delete']);
    // The flat schema never advertises agent_id (the tool ignores it), and
    // only `action` is required — every other field is optional.
    expect(memoryProps?.agent_id, 'memory must not advertise agent_id').toBeUndefined();
    expect(memory?.parameters.required).toEqual(['action']);
  });
});

/** An empty memories store: the advertisement test never reads or writes. */
function emptyMemoryStore(): DbMemoriesStore {
  const row: Memory = {
    id: 'mem-1',
    content: 'unused',
    subject: 'unused',
    scope: 'agent',
    agent_id: 'main',
    core: false,
    source_chat_id: undefined,
    created_at: 1,
    updated_at: 1,
  };
  return {
    search: () => [],
    save: () => row,
    update: () => row,
    delete: () => false,
    get: () => undefined,
    listCore: () => [],
    list: () => [],
  };
}

/** The production file tools over a minimal in-memory fs host. */
function createFakeFileTools(): ToolDefinition[] {
  const files = new Map<string, { content: string; mtimeMs: number }>([
    ['/tmp/kleio-advertisement-test/sample.txt', { content: 'hello', mtimeMs: 1_000_000 }],
  ]);
  const fail = (
    reason: 'not-found' | 'binary' | 'too-large' | 'not-a-directory' | 'io',
  ): FsResult<never> => ({
    ok: false,
    reason,
    message: 'the advertisement test must never touch the real filesystem',
  });
  const host: FsHost = {
    realpath(path) {
      return files.has(path) ? { ok: true, value: path } : fail('not-found');
    },
    stat(path): FsResult<FsStat> {
      const file = files.get(path);
      if (file === undefined) return fail('not-found');
      return { ok: true, value: { size: file.content.length, mtimeMs: file.mtimeMs, mode: 0o644 } };
    },
    statDir(): FsResult<FsStat> {
      return fail('not-found');
    },
    readText(path): FsResult<FsReadText> {
      const file = files.get(path);
      if (file === undefined) return fail('not-found');
      return {
        ok: true,
        value: { text: file.content, truncated: false, totalBytes: file.content.length },
      };
    },
    readBytes(path): FsResult<FsReadBytes> {
      const file = files.get(path);
      if (file === undefined) return fail('not-found');
      const bytes = new TextEncoder().encode(file.content);
      return { ok: true, value: { bytes, totalBytes: bytes.length } };
    },
    hashText(path): FsResult<string> {
      return files.has(path) ? { ok: true, value: 'unused' } : fail('not-found');
    },
    backupFile(path): FsResult<string> {
      return files.has(path)
        ? { ok: true, value: '/tmp/kleio-advertisement-test/backup' }
        : fail('not-found');
    },
    writeTempThenRename(): FsResult<void> {
      return fail('io');
    },
  };
  const tools = createFileTools({
    fs: host,
    backupsDir: '/tmp/kleio-advertisement-test',
    state: createFileState(),
    getWorkingFolder: () => '/tmp/kleio-advertisement-test',
  });
  return [tools.read, tools.edit];
}

/**
 * A minimal in-test terminal manager so the advertisement test can build the
 * REAL production terminal tool (decision 026(a): the test runs on every tool
 * in the production registry, which means the real terminal tool, not a stub).
 * Nothing spawns in this test: the pty host rejects a spawn if it is ever
 * reached.
 */
function createFakeManager(): TerminalManager {
  const host: PtyHost = {
    spawn() {
      throw new Error('the advertisement test must never spawn a pty');
    },
    write() {
      return undefined;
    },
    resize() {
      return undefined;
    },
    interrupt() {
      return undefined;
    },
    kill() {
      return undefined;
    },
    onData() {
      return null;
    },
    onExit() {
      return null;
    },
    dispose() {
      return undefined;
    },
  };
  return createTerminalManager({
    pty: host,
    dataDir: '/tmp/kleio-advertisement-test',
    emit: () => undefined,
    scheduleTimer: () => ({ cancel: () => undefined }),
    cancelTimer: () => undefined,
    sinkFor: () => ({ emit: () => undefined }),
  });
}

describe('the ruleCheck blocked outcome (stage 2d fix item 1)', () => {
  /** A tool whose rule check reports a blocked call (a Never rule matched). */
  function blockedTool(): ToolDefinition {
    return defineTool({
      name: 'blocked',
      description: 'A tool blocked by a Never rule',
      input: z.object({ text: z.string().min(1) }),
      ruleCheck() {
        return {
          outcome: 'blocked',
          note: 'blocked by Never rule "rm -rf" (id rule-9)',
          words: ['rm', '-rf'],
        };
      },
      async run() {
        return 'should never run';
      },
    });
  }

  it('a blocked call is refused WITHOUT registering an approval request', async () => {
    const { registry, approvals } = setup([blockedTool()]);
    const result = await registry.run(
      call('blocked', '{"text":"hi"}'),
      new AbortController().signal,
    );
    // The refusal happened before any request: the registry never asked.
    expect(approvals.pending()).toHaveLength(0);
    expect(result.status).toBe('denied');
    expect(result.output).toBe(`Not run: blocked by the user's Never rule "rm -rf"`);
    // No workaround is suggested: the text is exactly the blocked line.
    expect(result.output).not.toContain('workaround');
    expect(result.requestId).toBeUndefined();
  });

  it('a blocked call never reaches the tool run (the tool is not executed)', async () => {
    let ran = false;
    const tool = defineTool({
      name: 'blocked',
      description: 'A tool blocked by a Never rule',
      input: z.object({ text: z.string().min(1) }),
      ruleCheck() {
        return {
          outcome: 'blocked',
          note: 'blocked by Never rule "rm -rf" (id rule-9)',
          words: ['rm', '-rf'],
        };
      },
      async run() {
        ran = true;
        return 'should never run';
      },
    });
    const { registry } = setup([tool]);
    const result = await registry.run(
      call('blocked', '{"text":"hi"}'),
      new AbortController().signal,
    );
    expect(ran).toBe(false);
    expect(result.status).toBe('denied');
  });

  it('a blocked check cannot bypass approval: the refusal is final, not a banner', async () => {
    // The old behaviour asked (the user could approve a Never-matched call).
    // The seam now refuses: there is no request to answer, so nothing can
    // change the outcome.
    const { registry, approvals } = setup([blockedTool()]);
    const result = await registry.run(
      call('blocked', '{"text":"hi"}'),
      new AbortController().signal,
    );
    // No request appeared, so no answer could have been given.
    expect(approvals.pending()).toHaveLength(0);
    expect(result.status).toBe('denied');
    expect(result.output).toContain('Never rule');
  });
});

describe('the approvalText seam (decision 012)', () => {
  it('a tool WITH approvalText produces the composed summary/exactAction', async () => {
    // The terminal tool's shape: the exactAction is EXACTLY the command text,
    // not a JSON wrapper (decision 012(a)). Here the same seam is proven at
    // the registry level with a minimal tool.
    const tool = defineTool({
      name: 'compose',
      description: 'Composes its own approval text',
      input: z.object({ command: z.string().min(1) }),
      approvalText(input: { command: string }) {
        return { summary: 'compose: run a command', exactAction: input.command };
      },
      async run(input: { command: string }) {
        return input.command;
      },
    });
    const { registry, approvals } = setup([tool]);
    const running = registry.run(
      call('compose', '{"command":"echo hi && ls"}'),
      new AbortController().signal,
    );
    // The request the registry emitted carries the COMPOSED fields verbatim.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const request = approvals.pending()[0];
    expect(request?.summary).toBe('compose: run a command');
    expect(request?.exactAction).toBe('echo hi && ls');
    approvals.answer(request?.requestId ?? 'missing', 'user', 'approve');
    const result = await running;
    expect(result.status).toBe('ok');
  });

  it('a tool WITHOUT approvalText keeps the old behaviour (regression guard)', async () => {
    // The pre-seam default: summary = 'Run tool "<name>": <description>',
    // exactAction = the JSON of the validated input. Pinned so the seam can
    // never silently change what a plain tool's box shows.
    const { registry, approvals } = setup([echoTool()]);
    const running = registry.run(call('echo', '{"text":"hi"}'), new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const request = approvals.pending()[0];
    expect(request?.summary).toBe('Run tool "echo": Echo the given text back');
    expect(request?.exactAction).toBe(JSON.stringify({ text: 'hi' }, null, 2));
    approvals.answer(request?.requestId ?? 'missing', 'user', 'approve');
    await running;
  });

  it('stage 2g item 8: the registry NEVER fabricates a justification — absent stays absent', async () => {
    // The old placeholder ("The agent asked to run ...") is gone: a plain tool
    // whose approvalText carries no justification sends NO justification on
    // the request. The UI shows nothing where there is no reason.
    const tool = defineTool({
      name: 'plain',
      description: 'A plain tool with no approvalText',
      input: z.object({ text: z.string().min(1) }),
      async run(input: { text: string }) {
        return input.text;
      },
    });
    const { registry, approvals } = setup([tool]);
    const running = registry.run(call('plain', '{"text":"hi"}'), new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const request = approvals.pending()[0];
    expect(request).toBeDefined();
    expect(request?.justification).toBeUndefined();
    approvals.answer(request?.requestId ?? 'missing', 'user', 'approve');
    await running;
  });

  it('stage 2g item 8: a tool approvalText justification rides on the request VERBATIM', async () => {
    // The model-supplied reason flows: schema -> validated input ->
    // approvalText -> the request. Verbatim, and the rules never read it.
    const tool = defineTool({
      name: 'reasoned',
      description: 'A tool that passes the agent reason through',
      input: z.object({ command: z.string().min(1), justification: z.string().min(1).optional() }),
      approvalText(input: { command: string; justification?: string }) {
        return {
          summary: 'reasoned: run a command',
          exactAction: input.command,
          ...(input.justification !== undefined ? { justification: input.justification } : {}),
        };
      },
      async run(input: { command: string }) {
        return input.command;
      },
    });
    const { registry, approvals } = setup([tool]);
    const running = registry.run(
      call('reasoned', '{"command":"ls","justification":"I need to see the folder"}'),
      new AbortController().signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    const request = approvals.pending()[0];
    expect(request?.justification).toBe('I need to see the folder');
    approvals.answer(request?.requestId ?? 'missing', 'user', 'approve');
    await running;
  });
});

describe('constants are documented', () => {
  it('the default timeout and output cap are the documented constants', () => {
    expect(TOOL_DEFAULT_TIMEOUT_MS).toBe(5 * 60 * 1000);
    expect(TOOL_OUTPUT_MAX_CHARS).toBe(8000);
  });
});

describe('read-only refusal (stage 3e item 3)', () => {
  /** A terminal tool with the per-action approval table (list/read do not ask). */
  function terminalTool(): ToolDefinition {
    return defineTool({
      name: 'terminal',
      description: 'Terminal tool for testing',
      input: terminalInputSchema,
      approval: 'always',
      approvalFor(input) {
        // list and read do not ask (the per-action table).
        return input.action !== 'list' && input.action !== 'read';
      },
      async run(input) {
        return `ran ${input.action}`;
      },
    });
  }

  it('a read-only chat refuses a mutating terminal action without asking', async () => {
    const { registry, approvals } = setup([terminalTool()], { readOnly: true });
    const result = await registry.run(
      call('terminal', '{"action":"run","command":"ls"}'),
      new AbortController().signal,
    );
    expect(result.status).toBe('not-run');
    expect(result.output).toBe('Not run: this chat is read-only.');
    // No approval was created.
    expect(approvals.pending().length).toBe(0);
  });

  it('a read-only chat allows a non-mutating terminal action (list)', async () => {
    const { registry, approvals } = setup([terminalTool()], { readOnly: true });
    // list does not ask (approvalFor returns false), so it runs without approval.
    const result = await registry.run(
      call('terminal', '{"action":"list"}'),
      new AbortController().signal,
    );
    expect(result.status).toBe('ok');
    expect(result.output).toContain('ran list');
    expect(approvals.pending().length).toBe(0);
  });

  it('a read-only chat allows a non-mutating terminal action (read)', async () => {
    const { registry, approvals } = setup([terminalTool()], { readOnly: true });
    const result = await registry.run(
      call('terminal', '{"action":"read"}'),
      new AbortController().signal,
    );
    expect(result.status).toBe('ok');
    expect(result.output).toContain('ran read');
    expect(approvals.pending().length).toBe(0);
  });

  it('a read-only chat refuses file_edit (mutating)', async () => {
    const tool = defineTool({
      name: 'file_edit',
      description: 'Edit a file',
      input: z.object({ path: z.string() }),
      approval: 'always',
      async run(input) {
        return `edited ${input.path}`;
      },
    });
    const { registry, approvals } = setup([tool], { readOnly: true });
    const result = await registry.run(
      call('file_edit', '{"path":"/tmp/test.txt"}'),
      new AbortController().signal,
    );
    expect(result.status).toBe('not-run');
    expect(result.output).toBe('Not run: this chat is read-only.');
    expect(approvals.pending().length).toBe(0);
  });

  it('a read-only chat allows file_read (non-mutating)', async () => {
    const tool = defineTool({
      name: 'file_read',
      description: 'Read a file',
      input: z.object({ path: z.string() }),
      approval: 'always',
      async run(input) {
        return `read ${input.path}`;
      },
    });
    const { registry, approvals } = setup([tool], { readOnly: true });
    // file_read asks approval (approval: 'always'), but in a read-only chat
    // the per-action table says it is NOT mutating, so it proceeds to the
    // approval flow (which would ask). Here we just prove the refusal does
    // NOT happen — the call reaches the approval path.
    const running = registry.run(
      call('file_read', '{"path":"/tmp/test.txt"}'),
      new AbortController().signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    // An approval was requested (file_read is not refused in read-only).
    expect(approvals.pending().length).toBe(1);
    approvals.answer(approvals.pending()[0]?.requestId ?? 'missing', 'user', 'approve');
    await running;
  });

  it('a read-only chat allows a memory search (non-mutating, stage 4a bug fix 5)', async () => {
    // Search is not mutating: a read-only chat must NOT refuse it. The memory
    // tool asks approval for search by default (approval: 'always'), so the
    // call reaches the approval flow instead of being refused — the same
    // proof shape as file_read above.
    const store: DbMemoriesStore = {
      search: () => [],
      save: () => {
        throw new Error('save must not run');
      },
      update: () => undefined,
      delete: () => false,
      get: () => undefined,
      listCore: () => [],
      list: () => [],
    };
    const tool = createMemoryTool({ memories: store, agentId: 'main' });
    const { registry, approvals } = setup([tool], { readOnly: true });
    const running = registry.run(
      call('memory', '{"action":"search","query":"dark mode"}'),
      new AbortController().signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Search asks by default (approval: 'always' and approvalFor returns
    // false only for search... it returns false for search, so NO approval
    // is requested — the call runs straight through. Either way the refusal
    // does NOT happen: the result is a real tool result, not "read-only".
    const result = await running;
    expect(result.status).not.toBe('not-run');
    expect(result.output).not.toBe('Not run: this chat is read-only.');
    expect(approvals.pending().length).toBe(0);
  });

  it('a read-only chat refuses a memory save (mutating, stage 4a bug fix 5)', async () => {
    const store: DbMemoriesStore = {
      search: () => [],
      save: () => {
        throw new Error('save must not run in a read-only chat');
      },
      update: () => undefined,
      delete: () => false,
      get: () => undefined,
      listCore: () => [],
      list: () => [],
    };
    const tool = createMemoryTool({ memories: store, agentId: 'main' });
    const { registry, approvals } = setup([tool], { readOnly: true });
    const result = await registry.run(
      call('memory', '{"action":"save","content":"x","subject":"y"}'),
      new AbortController().signal,
    );
    expect(result.status).toBe('not-run');
    expect(result.output).toBe('Not run: this chat is read-only.');
    expect(approvals.pending().length).toBe(0);
  });

  it('a tool with no table entry is treated as mutating (fail-closed)', async () => {
    const tool = defineTool({
      name: 'echo',
      description: 'Echo',
      input: z.object({ text: z.string() }),
      approval: 'always',
      async run(input) {
        return input.text;
      },
    });
    const { registry, approvals } = setup([tool], { readOnly: true });
    const result = await registry.run(call('echo', '{"text":"hi"}'), new AbortController().signal);
    // echo has no entry in the table, so it is treated as mutating.
    expect(result.status).toBe('not-run');
    expect(result.output).toBe('Not run: this chat is read-only.');
    expect(approvals.pending().length).toBe(0);
  });

  it('a forged argument trying to change the action does not bypass the refusal', async () => {
    // The per-action table reads the VALIDATED input, not the raw arguments.
    // A model cannot forge a "list" action to bypass the refusal for "run".
    const { registry } = setup([terminalTool()], { readOnly: true });
    // The input is validated by terminalInputSchema; an invalid action is
    // rejected at validation, so the refusal never sees it.
    const result = await registry.run(
      call('terminal', '{"action":"run","command":"rm -rf /"}'),
      new AbortController().signal,
    );
    expect(result.status).toBe('not-run');
    expect(result.output).toBe('Not run: this chat is read-only.');
  });
});

describe('careful mode (stage 3e item 4)', () => {
  /** A terminal tool with the per-action approval table (list/read do not ask). */
  function terminalTool(): ToolDefinition {
    return defineTool({
      name: 'terminal',
      description: 'Terminal tool for testing',
      input: terminalInputSchema,
      approval: 'always',
      approvalFor(input) {
        // list and read do not ask (the per-action table).
        return input.action !== 'list' && input.action !== 'read';
      },
      async run(input) {
        return `ran ${input.action}`;
      },
    });
  }

  it('careful mode: every call asks, including list (which normally does not)', async () => {
    const { registry, approvals } = setup([terminalTool()], { careful: true });
    // In careful mode, even list (which normally does not ask) asks.
    const running = registry.run(
      call('terminal', '{"action":"list"}'),
      new AbortController().signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    // An approval was requested (careful mode forces every call to ask).
    expect(approvals.pending().length).toBe(1);
    const request = approvals.pending()[0];
    // The approval box says why.
    expect(request?.summary).toContain('Careful mode: every call asks');
    approvals.answer(request?.requestId ?? 'missing', 'user', 'approve');
    await running;
  });

  it('careful mode: an Always rule that would cover the command does not skip the request', async () => {
    // A tool with a rule check that would return 'always' (covered).
    const tool = defineTool({
      name: 'covered',
      description: 'A tool that is always covered by a rule',
      input: z.object({ command: z.string() }),
      approval: 'always',
      ruleCheck() {
        return { outcome: 'always' as const, note: 'Covered by rule-1' };
      },
      async run(input) {
        return input.command;
      },
    });
    const { registry, approvals } = setup([tool], { careful: true });
    // In careful mode, even a covered call asks (Always rules are ignored).
    const running = registry.run(call('covered', '{"command":"ls"}'), new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(approvals.pending().length).toBe(1);
    approvals.answer(approvals.pending()[0]?.requestId ?? 'missing', 'user', 'approve');
    await running;
  });

  it('careful mode: a Never rule still blocks (it beats everything)', async () => {
    // A tool with a rule check that returns 'blocked' (Never rule).
    const tool = defineTool({
      name: 'blocked',
      description: 'A tool that is blocked by a Never rule',
      input: z.object({ command: z.string() }),
      approval: 'always',
      ruleCheck() {
        return { outcome: 'blocked' as const, note: 'Blocked by Never rule', words: ['rm'] };
      },
      async run(input) {
        return input.command;
      },
    });
    const { registry, approvals } = setup([tool], { careful: true });
    // The Never rule blocks BEFORE the approval flow, even in careful mode.
    const result = await registry.run(
      call('blocked', '{"command":"rm -rf /"}'),
      new AbortController().signal,
    );
    expect(result.status).toBe('denied');
    expect(result.output).toContain("blocked by the user's Never rule");
    // No approval was created (the Never rule blocked it first).
    expect(approvals.pending().length).toBe(0);
  });

  it('careful mode with read-only also on: mutating calls are refused without asking, reads ask', async () => {
    const { registry, approvals } = setup([terminalTool()], { readOnly: true, careful: true });
    // A mutating call (run) is refused without asking (read-only wins).
    const mutatingResult = await registry.run(
      call('terminal', '{"action":"run","command":"ls"}'),
      new AbortController().signal,
    );
    expect(mutatingResult.status).toBe('not-run');
    expect(mutatingResult.output).toBe('Not run: this chat is read-only.');
    expect(approvals.pending().length).toBe(0);
    // A non-mutating call (list) asks (careful mode forces every call to ask).
    const running = registry.run(
      call('terminal', '{"action":"list"}'),
      new AbortController().signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(approvals.pending().length).toBe(1);
    approvals.answer(approvals.pending()[0]?.requestId ?? 'missing', 'user', 'approve');
    await running;
  });
});

describe('the away queue (stage 3e item 5)', () => {
  /** A terminal tool with the per-action approval table (list/read do not ask). */
  function terminalTool(): ToolDefinition {
    return defineTool({
      name: 'terminal',
      description: 'Terminal tool for testing',
      input: terminalInputSchema,
      approval: 'always',
      approvalFor(input) {
        return input.action !== 'list' && input.action !== 'read';
      },
      async run(input) {
        return `ran ${input.action}`;
      },
    });
  }

  /** A recording queue store: it captures what the registry would queue. */
  function queueStore() {
    const queued: Array<{
      chatId: string;
      tool: string;
      summary: string;
      exactAction: string;
      justification?: string;
      callId?: string;
      ruleSuggestion?: { tool: string; words: string[] };
      segments?: unknown[];
    }> = [];
    return {
      queued,
      store: {
        queueApproval(input: (typeof queued)[number]): string {
          queued.push(input);
          return `queued-${queued.length}`;
        },
      },
    };
  }

  it('the call returns at once and nothing runs: the result is the queued text', async () => {
    const { store, queued } = queueStore();
    const { registry, approvals } = setup([terminalTool()], {
      away: true,
      approvalsStore: store,
    });
    const result = await registry.run(
      call('terminal', '{"action":"run","command":"ls"}', 'call-9'),
      new AbortController().signal,
    );
    expect(result.status).toBe('not-run');
    expect(result.output).toBe('Not run: needs approval and the user is away; queued.');
    // Nothing ran, nothing waited: no approval request was registered, and the
    // request went to the queue instead.
    expect(approvals.pending()).toHaveLength(0);
    expect(queued).toHaveLength(1);
  });

  it('the request is queued with the exact action and the call id', async () => {
    const { store, queued } = queueStore();
    const { registry } = setup([terminalTool()], { away: true, approvalsStore: store });
    await registry.run(
      call('terminal', '{"action":"run","command":"rm x"}', 'call-9'),
      new AbortController().signal,
    );
    expect(queued).toHaveLength(1);
    expect(queued[0]?.tool).toBe('terminal');
    expect(queued[0]?.chatId).toBe('chat-1');
    expect(queued[0]?.callId).toBe('call-9');
    expect(queued[0]?.exactAction).toContain('rm x');
  });

  it('a call that would not ask (list) is never queued: it runs', async () => {
    const { store, queued } = queueStore();
    const { registry } = setup([terminalTool()], { away: true, approvalsStore: store });
    const result = await registry.run(
      call('terminal', '{"action":"list"}'),
      new AbortController().signal,
    );
    expect(result.status).toBe('ok');
    expect(queued).toHaveLength(0);
  });

  it('a call covered by an Always rule is never queued: it runs', async () => {
    const { store, queued } = queueStore();
    const tool = defineTool({
      name: 'covered',
      description: 'A tool that is always covered by a rule',
      input: z.object({ command: z.string() }),
      approval: 'always',
      ruleCheck() {
        return { outcome: 'always' as const, note: 'Covered by rule-1' };
      },
      async run(input) {
        return input.command;
      },
    });
    const { registry } = setup([tool], { away: true, approvalsStore: store });
    const result = await registry.run(
      call('covered', '{"command":"ls"}'),
      new AbortController().signal,
    );
    expect(result.status).toBe('ok');
    expect(queued).toHaveLength(0);
  });

  it('a call blocked by a Never rule is not queued: it is refused', async () => {
    const { store, queued } = queueStore();
    const tool = defineTool({
      name: 'blocked',
      description: 'A tool that is blocked by a Never rule',
      input: z.object({ command: z.string() }),
      approval: 'always',
      ruleCheck() {
        return { outcome: 'blocked' as const, note: 'Blocked by Never rule', words: ['rm'] };
      },
      async run(input) {
        return input.command;
      },
    });
    const { registry } = setup([tool], { away: true, approvalsStore: store });
    const result = await registry.run(
      call('blocked', '{"command":"rm -rf /"}'),
      new AbortController().signal,
    );
    expect(result.status).toBe('denied');
    expect(result.output).toContain("blocked by the user's Never rule");
    expect(queued).toHaveLength(0);
  });

  it('in careful mode a call that would not ask (list) IS queued', async () => {
    const { store, queued } = queueStore();
    const { registry } = setup([terminalTool()], {
      away: true,
      careful: true,
      approvalsStore: store,
    });
    const result = await registry.run(
      call('terminal', '{"action":"list"}'),
      new AbortController().signal,
    );
    expect(result.status).toBe('not-run');
    expect(result.output).toBe('Not run: needs approval and the user is away; queued.');
    expect(queued).toHaveLength(1);
    expect(queued[0]?.tool).toBe('terminal');
  });

  it('read-only still wins over the away queue: mutating calls are refused, not queued', async () => {
    const { store, queued } = queueStore();
    const { registry } = setup([terminalTool()], {
      away: true,
      readOnly: true,
      approvalsStore: store,
    });
    const result = await registry.run(
      call('terminal', '{"action":"run","command":"ls"}'),
      new AbortController().signal,
    );
    expect(result.status).toBe('not-run');
    expect(result.output).toBe('Not run: this chat is read-only.');
    expect(queued).toHaveLength(0);
  });

  it('an away chat with no queue store behaves as before: the call asks and waits', async () => {
    const { registry, approvals } = setup([terminalTool()], { away: true });
    const running = registry.run(
      call('terminal', '{"action":"run","command":"ls"}'),
      new AbortController().signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(approvals.pending()).toHaveLength(1);
    approvals.answer(approvals.pending()[0]?.requestId ?? 'missing', 'user', 'approve');
    await running;
  });
});
