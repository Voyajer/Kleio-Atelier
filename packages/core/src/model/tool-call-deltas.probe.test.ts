import { describe, expect, it } from 'vitest';

import type { ModelClient } from './client.js';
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
async function drain(client: ModelClient) {
  const stream = client.stream(
    { messages: [{ role: 'user', content: 'hi' }], model: 'm' },
    new AbortController().signal,
  );
  const chunks: unknown[] = [];
  for (;;) {
    const step = await stream.next();
    if (step.done) break;
    chunks.push(step.value);
  }
  return chunks;
}

/**
 * THROWAWAY PROBE (task A, STAGE-2.md 2b item 3).
 *
 * The parser has NO tool-call awareness today: `chatChunkSchema` reads only
 * `delta.content` and the two reasoning fields. These tests demonstrate what
 * the current hand-rolled parser concretely does with the REAL Unsloth Studio /
 * llama.cpp tool-call stream shapes (see docs/decisions/006, 007 for the real
 * server's other quirks):
 *
 *  1. a tool call arriving as ONE complete delta,
 *  2. the same call's `arguments` arriving as PARTIAL JSON fragments across
 *     three SSE chunks (`{"query":"hi"}` split as `{"que`, `ry":"h`, `i"}`),
 *  3. two PARALLEL tool calls interleaved by `index`,
 *  4. MALFORMED arguments JSON.
 *
 * The assertions pin the current (lossy) behaviour so the decision in
 * docs/decisions/010-tool-call-parsing.md rests on evidence, not memory.
 */
describe('PROBE: current parser vs real tool-call delta streams', () => {
  const client = (sse: string) =>
    createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: sseFetch(sse) });

  it('1. a complete tool_call delta is SILENTLY DROPPED (no chunk, no error)', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"web_search","arguments":"{\\"query\\":\\"hi\\"}"}}]}}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const chunks = await drain(client(sse));
    // The tool call produced NOTHING the caller can see: not a chunk, not an
    // error. A turn built on this client would "complete" having silently lost
    // the only thing the model said.
    expect(chunks).toEqual([]);
  });

  it('2. arguments split across three SSE chunks are silently dropped', async () => {
    // The real llama.cpp server streams arguments as partial JSON fragments.
    // Even a parser that read `delta.tool_calls` per chunk would see three
    // unusable fragments: `{"que`, `ry":"h`, `i"}`.
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"web_search","arguments":"{\\"que"}}]}}]}',
      '',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ry":"h"}}]}}]}',
      '',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"i"}"}}]}}]}',
      '',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const chunks = await drain(client(sse));
    expect(chunks).toEqual([]);
  });

  it('3. parallel tool calls interleaved by index are silently dropped', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","type":"function","function":{"name":"one","arguments":"{}"}},{"index":1,"id":"b","type":"function","function":{"name":"two","arguments":"{}"}}]}}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const chunks = await drain(client(sse));
    expect(chunks).toEqual([]);
  });

  it('4. malformed arguments JSON are silently dropped like everything else', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c","type":"function","function":{"name":"broken","arguments":"{not json"}}]}}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const chunks = await drain(client(sse));
    expect(chunks).toEqual([]);
  });

  it('5. a text delta in the SAME stream still works, proving the drops are specific to tool_calls', async () => {
    const sse = ['data: {"choices":[{"delta":{"content":"hi"}}]}', '', 'data: [DONE]', ''].join(
      '\n',
    );
    const chunks = await drain(client(sse));
    expect(chunks).toEqual([{ kind: 'text', text: 'hi' }]);
  });
});
