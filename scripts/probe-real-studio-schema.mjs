// Item 1(d) of the stage-2 live-testing fix pass: prove the flat advertised
// terminal schema against the REAL Unsloth Studio at http://localhost:8888/v1.
//
// SAFETY: this script SENDS ONE chat completion asking the model to call the
// terminal tool with action "open", prints the RAW tool call the model emits,
// and STOPS. It never runs a tool, never spawns a shell, never touches the
// filesystem. No API key is read or sent (the local Studio needs none; a key
// can be supplied with KLEIO_PROBE_API_KEY, never printed).
//
// Usage: node scripts/probe-real-studio-schema.mjs [baseUrl]
// Default baseUrl: http://localhost:8888/v1

const baseUrl = process.argv[2] ?? 'http://localhost:8888/v1';

// The EXACT schema the registry advertises for `terminal` after decision
// 026: one flat object, no $schema, action as an enum, per-action fields
// optional with descriptions that say which actions need them. Kept as a
// literal here on purpose — the probe must send what the APP sends, and the
// app's schema is pinned by tools.test.ts ("every advertised schema is a flat
// object"). If this drifts from the registry, that test is the one that
// fails, not this probe.
const terminalParameters = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['open', 'run', 'read', 'send_input', 'interrupt', 'close', 'list'],
      description:
        'The action to perform. open: a new terminal. run: run a command and wait for it to finish. ' +
        'read: new terminal output since a cursor. send_input: write text to a terminal. ' +
        'interrupt: send Ctrl-C to the foreground job. close: close a terminal. list: list the chat terminals.',
    },
    cwd: {
      type: 'string',
      description:
        'Working folder for the new terminal. Optional: only used by "open", and when omitted the chat working folder is used.',
    },
    terminalId: {
      type: 'string',
      description:
        'Terminal id. REQUIRED for run, read, send_input, interrupt, close. Not used by open or list.',
    },
    command: {
      type: 'string',
      description:
        'The command text to run. REQUIRED for run. Exactly the bytes written to the shell.',
    },
    timeoutMs: {
      type: 'number',
      description:
        'How long run waits in milliseconds (clamped 1000-600000, default 30000). Optional, run only.',
    },
    cursor: {
      type: 'number',
      description:
        'Read output produced after this cursor; 0 or omitted means everything held. Optional, read only.',
    },
    text: {
      type: 'string',
      description: 'The text to write to the terminal. REQUIRED for send_input.',
    },
  },
  required: ['action'],
};

const body = {
  model: process.env.KLEIO_PROBE_MODEL ?? 'qwen3.8-27b',
  messages: [
    {
      role: 'user',
      content: 'Open a new terminal using the terminal tool. Call the tool now.',
    },
  ],
  tools: [
    {
      type: 'function',
      function: {
        name: 'terminal',
        description:
          'Run commands in a persistent bash terminal and manage it: open, run, read output, send input, interrupt, close, list.',
        parameters: terminalParameters,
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
console.log('--- request tools[0].function.parameters ---');
console.log(JSON.stringify(terminalParameters, null, 2));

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
