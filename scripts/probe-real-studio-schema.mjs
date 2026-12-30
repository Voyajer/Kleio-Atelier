// Stage-4 follow-up item 1: prove the flat advertised MEMORY schema against
// the REAL Unsloth Studio at http://localhost:8888/v1 — the live bug was the
// model calling `memory` with {} every time because the advertised schema
// was a top-level oneOf (decision 026). The terminal probe of the
// stage-2 fix pass proved the same shape for `terminal`.
//
// SAFETY: this script SENDS ONE chat completion asking the model to call the
// memory tool with a SAVE, prints the RAW tool call the model emits, and
// STOPS. It never runs a tool, never spawns a shell, never touches the
// filesystem, never saves a memory. No API key is read or sent (the local
// Studio needs none; a key can be supplied with KLEIO_PROBE_API_KEY, never
// printed).
//
// Usage: node scripts/probe-real-studio-schema.mjs [baseUrl]
// Default baseUrl: http://localhost:8888/v1

const baseUrl = process.argv[2] ?? 'http://localhost:8888/v1';

// The EXACT schema the registry advertises for `memory` after the stage-4
// follow-up: one flat object, no $schema, action as an enum, every other
// field optional with short descriptions. `agent_id` is NOT advertised.
// Kept as a literal here on purpose — the probe must send what the APP
// sends; the app's schema is pinned by tools.test.ts ("every advertised
// schema is a flat object").
const memoryParameters = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['search', 'save', 'update', 'delete'],
      description:
        'The action to perform. search: find memories by keyword (runs without asking). ' +
        'save: store a new memory. update: change an existing memory. delete: remove a memory.',
    },
    query: { type: 'string', description: 'The search text. REQUIRED for search.' },
    subject: { type: 'string', description: 'Short label for the memory. REQUIRED for save.' },
    content: {
      type: 'string',
      description: 'The memory text to store. REQUIRED for save; the new text for update.',
    },
    id: { type: 'string', description: 'The memory id. REQUIRED for update and delete.' },
    scope: {
      type: 'string',
      enum: ['global', 'agent'],
      description:
        'Filter by scope for search, or the scope to save with (default "agent"). Optional everywhere.',
    },
    core: {
      type: 'boolean',
      description:
        'Mark the memory as core (always loaded into later chats). Optional, save/update only.',
    },
    limit: {
      type: 'number',
      description: 'Maximum results for search (1-50). Optional, search only.',
    },
  },
  required: ['action'],
};

const body = {
  model: process.env.KLEIO_PROBE_MODEL ?? 'qwen3.8-27b',
  messages: [
    {
      role: 'user',
      content:
        'Remember this: the user prefers dark mode in every editor. ' +
        'Save it as a memory using the memory tool now.',
    },
  ],
  tools: [
    {
      type: 'function',
      function: {
        name: 'memory',
        description:
          'Search, save, update and delete memories. Search runs without asking. ' +
          'Save, update and delete ask for approval by default. Save only what the user said or confirmed, ' +
          'and never passwords or keys. Save only facts that will still matter in a later chat, ' +
          'never details of the current task; search first and update an existing memory ' +
          'instead of adding a near-duplicate.',
        parameters: memoryParameters,
      },
    },
  ],
  tool_choice: 'auto',
  stream: false,
};

const headers = { 'content-type': 'application/json' };
const apiKey = process.env.KLEIO_PROBE_API_KEY;
if (apiKey !== undefined && apiKey.length > 0) {
  headers.authorization = `Bearer ${apiKey}`;
}

console.log(`POST ${baseUrl}/chat/completions (model: ${body.model})`);
console.log('--- request tools[0].function.parameters (memory save) ---');
console.log(JSON.stringify(memoryParameters, null, 2));

const response = await fetch(`${baseUrl}/chat/completions`, {
  method: 'POST',
  headers,
  body: JSON.stringify(body),
});

if (!response.ok) {
  const text = await response.text();
  console.error(`HTTP ${String(response.status)}: ${text}`);
  process.exitCode = 1;
} else {
  const json = await response.json();
  const message = json.choices?.[0]?.message ?? {};
  console.log('--- raw response message ---');
  console.log(JSON.stringify(message, null, 2));
  const toolCalls = message.tool_calls ?? [];
  if (toolCalls.length === 0) {
    console.log('RESULT: the model emitted NO tool call.');
    console.log(`content: ${JSON.stringify(message.content ?? null)}`);
  } else {
    for (const [index, call] of toolCalls.entries()) {
      console.log(`--- tool call ${String(index)} ---`);
      console.log(`name: ${call.function?.name ?? '(none)'}`);
      console.log(`arguments (raw): ${call.function?.arguments ?? '(none)'}`);
      const raw = call.function?.arguments ?? '';
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = undefined;
      }
      const empty =
        parsed !== undefined &&
        typeof parsed === 'object' &&
        parsed !== null &&
        Object.keys(parsed).length === 0;
      console.log(`arguments parse as JSON: ${parsed !== undefined}`);
      console.log(`arguments are an empty object: ${empty}`);
      console.log(
        empty
          ? 'RESULT: the model STILL sent {} — the flat schema did not fix this model.'
          : 'RESULT: the model sent real arguments.',
      );
    }
  }
}
