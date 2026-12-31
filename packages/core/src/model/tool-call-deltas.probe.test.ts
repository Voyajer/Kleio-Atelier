import { describe, expect, it } from 'vitest';

import type { ModelClient, StreamChunk } from './client.js';
import { createOpenAiClient } from './openai-client.js';

/** A fetch stub that answers one SSE body for /v1/chat/completions. */
function sseFetch(sse: string) {
  const impl = (async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller): void {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode(sse));
        controller.close();
      },
    });
    return new Response(stream, { status: 200 });
  }) as unknown as typeof fetch;
  return impl;
}

/** Drain a stream and collect every chunk it yields. */
async function drain(client: ModelClient, signal = new AbortController().signal) {
  const stream = client.stream({ messages: [{ role: 'user', content: 'hi' }], model: 'm' }, signal);
  const chunks: StreamChunk[] = [];
  for (;;) {
    const step = await stream.next();
    if (step.done) break;
    chunks.push(step.value);
  }
  return chunks;
}

/** The tool-call chunks among a drained stream, in emission order. */
function toolCallsOf(chunks: StreamChunk[]): Extract<StreamChunk, { kind: 'tool-call' }>[] {
  return chunks.filter(
    (chunk): chunk is Extract<StreamChunk, { kind: 'tool-call' }> => chunk.kind === 'tool-call',
  );
}

/**
 * PERMANENT REGRESSION TEST (stage 2b item 3, decision 010).
 *
 * This file started life as a throwaway probe that pinned the OLD parser's
 * behaviour: every `delta.tool_calls` shape was SILENTLY DROPPED — no chunk,
 * no error — so a turn built on the client would "complete" having lost the
 * only thing the model said. The probe's evidence is what decision 010 rests
 * on, and the drop-behaviour it pinned is now pinned as the OLD behaviour:
 * every case below asserts the EXTENDED parser emits the call correctly.
 *
 * The shapes are the real Unsloth Studio / llama.cpp tool-call stream shapes
 * (see decisions 006/007 for the server's other quirks and 010 for the
 * evaluation): arguments as partial JSON fragments, parallel calls interleaved
 * by `index`, and malformed arguments JSON.
 *
 * Decision 010's required test list, mapped:
 *  1. `{"query":"hi"}` split across three SSE chunks → ONE complete call;
 *  2. two parallel calls interleaved by `index` → two complete calls, index order;
 *  3. malformed arguments → a call marked unparseable, raw text preserved;
 *  4. a tool call AND text deltas → both emitted, in order;
 *  5. abort mid-fragment-stream → quiet end, NO partial call emitted.
 * Plus: finish-reason handling, empty arguments, and no-index fallback.
 */
describe('tool-call delta streams (decision 010)', () => {
  const client = (sse: string) =>
    createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: sseFetch(sse) });

  it('1. a complete tool_call delta EMITS one call (the old probe: silently dropped)', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"web_search","arguments":"{\\"query\\":\\"hi\\"}"}}]}}]}',
      '',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const chunks = await drain(client(sse));

    expect(toolCallsOf(chunks)).toEqual([
      {
        kind: 'tool-call',
        id: 'call_1',
        name: 'web_search',
        arguments: '{"query":"hi"}',
        malformedArguments: false,
      },
    ]);
    // The call is emitted exactly ONCE, at the finish_reason — not once per
    // fragment, and not again at [DONE].
    expect(toolCallsOf(chunks)).toHaveLength(1);
  });

  it('2. arguments split across three SSE chunks arrive as ONE complete call', async () => {
    // The real llama.cpp server streams arguments as partial JSON fragments:
    // `{"query":"hi"}` split as `{"que`, `ry":"h`, `i"}`. A parser that read
    // `arguments` per chunk would see three unusable fragments; this one
    // concatenates them per `index` and emits only the completed call.
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"web_search","arguments":"{\\"que"}}]}}]}',
      '',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ry\\":\\"h"}}]}}]}',
      '',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"i\\"}"}}]}}]}',
      '',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const chunks = await drain(client(sse));

    expect(toolCallsOf(chunks)).toEqual([
      {
        kind: 'tool-call',
        id: 'call_1',
        name: 'web_search',
        arguments: '{"query":"hi"}',
        malformedArguments: false,
      },
    ]);
  });

  it('3. two parallel calls interleaved by index arrive complete, in index order', async () => {
    // Parallel calls are distinguished by `index`, never by arrival order:
    // the fragments below interleave the two calls, and each must still be
    // assembled whole.
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","type":"function","function":{"name":"one","arguments":"{\\"x\\""}}]}}]}',
      '',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"b","type":"function","function":{"name":"two","arguments":"{\\"y\\""}}]}}]}',
      '',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":":1}"}}]}}]}',
      '',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"arguments":":2}"}}]}}]}',
      '',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const chunks = await drain(client(sse));

    expect(toolCallsOf(chunks)).toEqual([
      { kind: 'tool-call', id: 'a', name: 'one', arguments: '{"x":1}', malformedArguments: false },
      { kind: 'tool-call', id: 'b', name: 'two', arguments: '{"y":2}', malformedArguments: false },
    ]);
  });

  it('3b. sequential calls, EACH with its own finish_reason, flush in stream order', async () => {
    // The follow-up item 1 two-call shape: one stream carries text, call 1,
    // text, call 2, text — with the server closing EACH call with its own
    // `finish_reason` chunk (the OpenAI wire's per-call completion signal).
    // The client must flush at each finish_reason, so the calls arrive in
    // stream order instead of both landing after the trailing text at [DONE].
    const sse = [
      'data: {"choices":[{"delta":{"content":"First. "}}]}',
      '',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"one","type":"function","function":{"name":"echo","arguments":"{\\"x\\":1}"}}]}}]}',
      '',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      '',
      'data: {"choices":[{"delta":{"content":"Middle. "}}]}',
      '',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"two","type":"function","function":{"name":"echo","arguments":"{\\"y\\":2}"}}]}}]}',
      '',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      '',
      'data: {"choices":[{"delta":{"content":"Second text. "}}]}',
      '',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const chunks = await drain(client(sse));

    // Both calls arrive, in index order, each complete.
    expect(toolCallsOf(chunks)).toEqual([
      {
        kind: 'tool-call',
        id: 'one',
        name: 'echo',
        arguments: '{"x":1}',
        malformedArguments: false,
      },
      {
        kind: 'tool-call',
        id: 'two',
        name: 'echo',
        arguments: '{"y":2}',
        malformedArguments: false,
      },
    ]);
    // The calls interleave with the text in stream order: call 1 before the
    // middle text, call 2 before the trailing text.
    const kinds = chunks.map((chunk) => chunk.kind);
    expect(kinds).toEqual(['text', 'tool-call', 'text', 'tool-call', 'text']);
  });

  it('4. malformed arguments surface as a call marked unparseable, raw text preserved', async () => {
    // Decision 010: the client hands the loop the FACTS and the loop owns the
    // verdict. `{not json` must never throw and never be dropped — it is a
    // call whose arguments did not parse, with the raw text kept.
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c","type":"function","function":{"name":"broken","arguments":"{not json"}}]}}]}',
      '',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const chunks = await drain(client(sse));

    expect(toolCallsOf(chunks)).toEqual([
      {
        kind: 'tool-call',
        id: 'c',
        name: 'broken',
        arguments: '{not json',
        malformedArguments: true,
      },
    ]);
  });

  it('4b. valid JSON that is not an object (a bare string) is also malformed', async () => {
    // llama.cpp-style servers can emit arguments that parse but are not an
    // object. The raw text is preserved and the marker says it is not usable
    // as an argument object; the loop decides what to do.
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"d","type":"function","function":{"name":"bare","arguments":"\\"just a string\\""}}]}}]}',
      '',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const chunks = await drain(client(sse));

    expect(toolCallsOf(chunks)).toEqual([
      {
        kind: 'tool-call',
        id: 'd',
        name: 'bare',
        arguments: '"just a string"',
        malformedArguments: true,
      },
    ]);
  });

  it('5. a tool call AND text deltas in the SAME stream emit both, in order', async () => {
    // Decision 010: a completed call is emitted when it is COMPLETE, which on
    // a stream is the finish_reason (or [DONE]/end of body). Text deltas keep
    // their relative order; the call lands after the text that streamed
    // alongside it — the loop sees every call exactly once, in completion
    // order, which is what "emit both, in order" means for a tool call.
    const sse = [
      'data: {"choices":[{"delta":{"content":"thinking aloud"}}]}',
      '',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"e","type":"function","function":{"name":"echo","arguments":"{}"}}]}}]}',
      '',
      'data: {"choices":[{"delta":{"content":" and calling"}}]}',
      '',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const chunks = await drain(client(sse));

    expect(chunks).toEqual([
      { kind: 'text', text: 'thinking aloud' },
      { kind: 'text', text: ' and calling' },
      { kind: 'tool-call', id: 'e', name: 'echo', arguments: '{}', malformedArguments: false },
    ]);
  });

  it('6. abort mid-fragment-stream ends quietly: NO partial call is emitted', async () => {
    // Decision 010: an aborted stream must not emit a partial call as
    // complete. The stream below delivers the first fragment and then hangs;
    // the caller aborts mid-flight and the stream ends without a tool call.
    const controller = new AbortController();
    let opened = false;
    const impl = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(streamController): void {
          const encoder = new TextEncoder();
          streamController.enqueue(
            encoder.encode(
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"f","type":"function","function":{"name":"hang","arguments":"{\\"a\\""}}]}}]}\n\n',
            ),
          );
          opened = true;
          // Never closes and never enqueues again: only the abort ends it.
        },
      });
      return new Response(stream, { status: 200 });
    }) as unknown as typeof fetch;
    const hanging = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });

    const running = drain(hanging, controller.signal);
    // Wait until the first fragment has been read, then abort mid-stream.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(opened).toBe(true);
    controller.abort();

    await expect(running).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('6b. a stream that ends after fragments (no [DONE], no finish) still emits the call', async () => {
    // End of body is a completion signal too: the server sent no more
    // fragments, so what was buffered is the complete call.
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"g","type":"function","function":{"name":"last","arguments":"{\\"k\\":1}"}}]}}]}',
      '',
    ].join('\n');
    const chunks = await drain(client(sse));

    expect(toolCallsOf(chunks)).toEqual([
      { kind: 'tool-call', id: 'g', name: 'last', arguments: '{"k":1}', malformedArguments: false },
    ]);
  });

  it('7. a finish_reason "stop" (not tool_calls) still flushes buffered calls', async () => {
    // Servers disagree about the finish_reason spelling for a tool-call turn.
    // The rule is presence, not value: any finish_reason completes the calls.
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"h","type":"function","function":{"name":"spelling","arguments":"{}"}}]}}]}',
      '',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const chunks = await drain(client(sse));

    expect(toolCallsOf(chunks)).toEqual([
      { kind: 'tool-call', id: 'h', name: 'spelling', arguments: '{}', malformedArguments: false },
    ]);
  });

  it('8. empty arguments are a valid no-argument call, NOT malformed', async () => {
    // The OpenAI shape for a no-argument call sends `"arguments":""`. The
    // loop treats that as `{}`; the client must not mark it malformed.
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"i","type":"function","function":{"name":"ping","arguments":""}}]}}]}',
      '',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const chunks = await drain(client(sse));

    expect(toolCallsOf(chunks)).toEqual([
      { kind: 'tool-call', id: 'i', name: 'ping', arguments: '', malformedArguments: false },
    ]);
  });

  it('9. fragments without a wire index still surface, one call per fragment', async () => {
    // A nonconforming server that omits `index` must not lose its calls:
    // each index-less fragment gets its own buffer in arrival order, so the
    // call SURFACES (decision 010) instead of being dropped as before.
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"j","type":"function","function":{"name":"noindex","arguments":"{}"}}]}}]}',
      '',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const chunks = await drain(client(sse));

    expect(toolCallsOf(chunks)).toEqual([
      { kind: 'tool-call', id: 'j', name: 'noindex', arguments: '{}', malformedArguments: false },
    ]);
  });

  it('10. a text-only stream is unchanged: no tool-call chunks appear', async () => {
    // The old probe's case 5, kept as a regression guard: text deltas behave
    // exactly as before the extension (decision 002/003/006/007 semantics).
    const sse = ['data: {"choices":[{"delta":{"content":"hi"}}]}', '', 'data: [DONE]', ''].join(
      '\n',
    );
    const chunks = await drain(client(sse));
    expect(chunks).toEqual([{ kind: 'text', text: 'hi' }]);
  });

  it('11. reasoning deltas still work alongside tool calls', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"reasoning":"hmm"}}]}',
      '',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"k","type":"function","function":{"name":"think","arguments":"{}"}}]}}]}',
      '',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const chunks = await drain(client(sse));

    expect(chunks).toEqual([
      { kind: 'reasoning', text: 'hmm' },
      { kind: 'tool-call', id: 'k', name: 'think', arguments: '{}', malformedArguments: false },
    ]);
  });
});
