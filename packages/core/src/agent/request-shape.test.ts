import { describe, expect, it } from 'vitest';

import type { ChatMessage } from '@kleio/protocol';

import { normaliseRequestMessages } from './request-shape.js';

/**
 * Part A item A3 (decision 044): the request-shape repair keeps the next model
 * request valid after a deletion left two user messages, two assistant
 * messages, a leading assistant message or an orphan tool result in the stored
 * history. These are the pure-function unit tests; the end-to-end proof (the
 * exact request the fake server receives after a real deletion) lives in
 * apps/desktop/src/core-host/delete-request-validity.test.ts.
 */

const user = (content: string): ChatMessage => ({ role: 'user', content });
const assistant = (content: string): ChatMessage => ({ role: 'assistant', content });
const system = (content: string): ChatMessage => ({ role: 'system', content });
const toolCallMessage = (id: string): ChatMessage => ({
  role: 'assistant',
  content: '',
  tool_calls: [{ id, type: 'function', function: { name: 'echo', arguments: '{}' } }],
});
const toolResult = (callId: string): ChatMessage => ({
  role: 'tool',
  content: 'done',
  tool_call_id: callId,
  name: 'echo',
});

describe('normaliseRequestMessages (decision 044, Part A item A3)', () => {
  it('leaves a well-formed conversation untouched', () => {
    const input = [system('sys'), user('a'), assistant('b')];
    expect(normaliseRequestMessages(input)).toEqual(input);
  });

  it('merges two USER messages in a row into one', () => {
    const input = [system('sys'), user('a'), user('b'), assistant('c')];
    expect(normaliseRequestMessages(input)).toEqual([system('sys'), user('a\nb'), assistant('c')]);
  });

  it('merges two ASSISTANT messages in a row into one', () => {
    const input = [system('sys'), user('a'), assistant('b'), assistant('c'), user('d')];
    expect(normaliseRequestMessages(input)).toEqual([
      system('sys'),
      user('a'),
      assistant('b\nc'),
      user('d'),
    ]);
  });

  it('does NOT merge a message that carries tool calls', () => {
    // An assistant message with tool_calls must keep its identity: merging it
    // would drop the calls or orphan the results.
    const input = [
      system('sys'),
      user('a'),
      toolCallMessage('call-1'),
      toolResult('call-1'),
      assistant('done'),
    ];
    expect(normaliseRequestMessages(input)).toEqual(input);
  });

  it('drops a chat that starts with an ASSISTANT message', () => {
    // Deleting the first user message can leave the transcript starting with
    // the reply. An OpenAI conversation must start with system or user.
    const input = [system('sys'), assistant('orphan reply'), user('a'), assistant('b')];
    expect(normaliseRequestMessages(input)).toEqual([system('sys'), user('a'), assistant('b')]);
  });

  it('drops a leading assistant run when there are several', () => {
    const input = [assistant('x'), assistant('y'), user('a')];
    expect(normaliseRequestMessages(input)).toEqual([user('a')]);
  });

  it('keeps system messages even when they lead', () => {
    const input = [system('sys'), assistant('orphan'), user('a')];
    expect(normaliseRequestMessages(input)).toEqual([system('sys'), user('a')]);
  });

  it('drops a TOOL result whose call was deleted (orphan result)', () => {
    // Deleting the assistant row that asked for the tool leaves its result
    // orphaned; the server rejects a result with no matching call.
    const input = [system('sys'), user('a'), toolResult('call-1'), assistant('b')];
    expect(normaliseRequestMessages(input)).toEqual([system('sys'), user('a'), assistant('b')]);
  });

  it('keeps a TOOL result whose call is still present', () => {
    const input = [
      system('sys'),
      user('a'),
      toolCallMessage('call-1'),
      toolResult('call-1'),
      assistant('b'),
    ];
    expect(normaliseRequestMessages(input)).toEqual(input);
  });

  it('never mutates the input', () => {
    const input = [system('sys'), user('a'), user('b'), assistant('c')];
    const snapshot = JSON.parse(JSON.stringify(input)) as ChatMessage[];
    normaliseRequestMessages(input);
    expect(input).toEqual(snapshot);
  });

  it('handles the full deletion-artefact soup in one pass', () => {
    // A chat after deleting several messages: leading assistant, orphan tool
    // result, two users in a row, two assistants in a row.
    const input = [
      system('sys'),
      assistant('leading orphan'),
      toolResult('gone-call'),
      user('u1'),
      user('u2'),
      assistant('a1'),
      assistant('a2'),
      toolCallMessage('call-2'),
      toolResult('call-2'),
      assistant('final'),
    ];
    expect(normaliseRequestMessages(input)).toEqual([
      system('sys'),
      user('u1\nu2'),
      assistant('a1\na2'),
      toolCallMessage('call-2'),
      toolResult('call-2'),
      assistant('final'),
    ]);
  });
});
