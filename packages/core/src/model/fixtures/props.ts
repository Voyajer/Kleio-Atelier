/**
 * Realistic /props fixtures for the OpenAI-compatible client tests.
 *
 * `LlamaCppProps` mirrors the shape of a real llama.cpp `GET /props` response
 * (as served by llama-server and Unsloth Studio): most generation settings are
 * nested under `default_generation_settings`, with `n_ctx` among them, and the
 * top level carries many unrelated fields (model_path, n_ctx_train, the slot
 * list, verbose booleans, ...). The noise matters: a reader that only scans
 * top-level keys would pick up nothing useful or, worse, a wrong number.
 */

/** A faithful llama.cpp /props body. n_ctx lives at default_generation_settings. */
export const llamaCppProps: Record<string, unknown> = {
  build_info: 'b4580-abcdef',
  model_path: '/home/user/.config/unsloth/models/qwen3-8b-q4_k_m.gguf',
  model_alias: 'qwen3',
  chat_template: 'qwen3',
  // Unrelated top-level numbers a naive reader might mistake for the window.
  n_ctx_train: 32768,
  n_ctx_max: 32768,
  n_parallel: 1,
  n_gpu_layers: 99,
  n_threads: 8,
  total_slots: 1,
  slot: [
    {
      id: 0,
      n_ctx: 0,
      n_sequences: 1,
      is_processing: false,
      prompt: 'hi',
    },
  ],
  timing_stats: {
    prompt_n: 4,
    prompt_ms: 12.5,
    prompt_per_token_ms: 3.125,
  },
  default_generation_settings: {
    n_ctx: 8192,
    n_gpu_layers: 99,
    seed: -1,
    params: {
      temperature: 0.7,
      top_k: 40,
      top_p: 0.95,
      min_p: 0.0,
    },
    // More unrelated noise inside the same block.
    antiprompt: ['<|user|>'],
    samplers: ['min_p', 'temperature', 'top_k', 'top_p'],
  },
  // A second llama.cpp field that must NOT be read as the window.
  vocab: {
    type: 'bpe',
  },
  n_vocab: 151936,
  modalities: {
    vision: false,
    audio: false,
  },
} as const;

/**
 * A body with the same noise but no context size anywhere: the nested n_ctx is
 * 0 (what llama.cpp emits before a model is loaded) and no top-level key exists.
 * Detection must fail on this.
 */
export const llamaCppPropsWithoutContext: Record<string, unknown> = {
  ...llamaCppProps,
  default_generation_settings: {
    n_ctx: 0,
    n_gpu_layers: 99,
    seed: -1,
    params: { temperature: 0.7, top_k: 40, top_p: 0.95, min_p: 0.0 },
    antiprompt: ['<|user|>'],
    samplers: ['min_p', 'temperature', 'top_k', 'top_p'],
  },
};
