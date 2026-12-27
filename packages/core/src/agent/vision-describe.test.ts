import { describe, expect, it } from 'vitest';

import { ModelError } from '../model/client.js';
import { createFakeModel } from './fake-model.js';
import { createDescriptionCache, describeImage } from './vision-describe.js';

/**
 * A minimal fake abort signal: the describe path only passes it through to
 * the client, and the core compiles without DOM (decision 008), so the tests
 * use a plain object instead of `AbortController`.
 */
const SIGNAL = { aborted: false } as const;

/**
 * Stage 3c item 6: the describeImage fallback tests.
 *
 * The cache is keyed by (hash, prompt): the same image with the same prompt
 * hits; a different prompt or a different image misses. The model call is the
 * fake, so no network is touched.
 */
describe('describeImage (stage 3c item 6)', () => {
  const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const HASH = 'abc123';
  const PROMPT = 'Describe this image.';

  it('calls the model and returns the description on a cache miss', async () => {
    const client = createFakeModel({ textChunks: ['A red circle'] });
    const cache = createDescriptionCache();
    const result = await describeImage({
      client,
      model: 'vision-model',
      prompt: PROMPT,
      bytes: PNG_BYTES,
      mime: 'image/png',
      hash: HASH,
      cache,
      signal: SIGNAL,
    });
    expect(result.description).toBe('A red circle');
    expect(result.fromCache).toBe(false);
    expect(result.model).toBe('vision-model');
  });

  it('returns the cached description without calling the model on a hit', async () => {
    const client = createFakeModel({ textChunks: ['A red circle'] });
    const cache = createDescriptionCache();
    const first = await describeImage({
      client,
      model: 'vision-model',
      prompt: PROMPT,
      bytes: PNG_BYTES,
      mime: 'image/png',
      hash: HASH,
      cache,
      signal: SIGNAL,
    });
    // A SECOND call with the same (hash, prompt) must not call the model:
    // a fresh fake that would fail the test if it were asked.
    const secondClient = createFakeModel({
      failWith: new ModelError('unknown', 'should not be called'),
    });
    const second = await describeImage({
      client: secondClient,
      model: 'vision-model',
      prompt: PROMPT,
      bytes: PNG_BYTES,
      mime: 'image/png',
      hash: HASH,
      cache,
      signal: SIGNAL,
    });
    expect(second.description).toBe(first.description);
    expect(second.fromCache).toBe(true);
  });

  it('a different prompt misses the cache', async () => {
    const client = createFakeModel({ textChunks: ['A red circle'] });
    const cache = createDescriptionCache();
    await describeImage({
      client,
      model: 'vision-model',
      prompt: PROMPT,
      bytes: PNG_BYTES,
      mime: 'image/png',
      hash: HASH,
      cache,
      signal: SIGNAL,
    });
    const secondClient = createFakeModel({ textChunks: ['What color is it?'] });
    const second = await describeImage({
      client: secondClient,
      model: 'vision-model',
      prompt: 'What color is it?',
      bytes: PNG_BYTES,
      mime: 'image/png',
      hash: HASH,
      cache,
      signal: SIGNAL,
    });
    expect(second.fromCache).toBe(false);
    expect(second.description).toBe('What color is it?');
  });

  it('a different image (hash) misses the cache', async () => {
    const client = createFakeModel({ textChunks: ['A red circle'] });
    const cache = createDescriptionCache();
    await describeImage({
      client,
      model: 'vision-model',
      prompt: PROMPT,
      bytes: PNG_BYTES,
      mime: 'image/png',
      hash: HASH,
      cache,
      signal: SIGNAL,
    });
    const secondClient = createFakeModel({ textChunks: ['A blue square'] });
    const second = await describeImage({
      client: secondClient,
      model: 'vision-model',
      prompt: PROMPT,
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d]),
      mime: 'image/png',
      hash: 'def456',
      cache,
      signal: SIGNAL,
    });
    expect(second.fromCache).toBe(false);
    expect(second.description).toBe('A blue square');
  });
});
