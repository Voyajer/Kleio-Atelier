# Decision 006: base URL tolerance and who persists the address that worked (stage 1.6 item 3)

## Context

A user types a base URL for Unsloth Studio. STAGE-1.md (line 17) suggests
`http://localhost:8888/v1`, but the same server — or a proxy in front of it —
often answers at the server root, and llama.cpp itself serves `/props` at the
root rather than under `/v1`. The two forms are both "right" depending on the
deployment, and Kleio only ever had one of them.

The failure was silent and misleading: a base URL that was off by one path
suffix produced a 404 on `/models`, which the client reported as
`model-not-found`, and the settings form said the server was broken. Nothing in
the UI could tell the user that the address was one `/v1` away from working.

Three constraints shaped the fix:

- **DESIGN.md §3 (line 44):** _"`ui` imports `protocol`. Never `core`, Node or
  Electron."_ The UI is not allowed to fetch, so any resolution must happen in
  the core and the result must reach the UI as data.
- **DESIGN.md §3 (line 46):** _"consider splitting a file past 300-400 lines."_
  `openai-client.ts` was already ~709 lines when this item started, so the rule
  could not simply be added there.
- **Decision 003** bounds any retry on a chat request: a re-sent completion can
  duplicate output, so the `stream_options` retry is allowed only when the server
  400s **before the first body byte**. A base-URL retry on a chat request would
  sit on the wrong side of that line.

And one constraint from the user's own brief, which is not a DESIGN.md decision
but is recorded here because it decides behaviour: the resolved form must be
**explicit**. Smuggling a detected value into a saved config is exactly what
decision 005 forbids for context sizes, and the same reasoning applies to an
address a probe discovered.

## Decision

1. **The rule is one retry, one suffix, nothing else.**
   `packages/core/src/model/base-url.ts` is the whole algorithm:
   - `baseUrlCandidates(base)` returns the address typed, then **at most one**
     alternative — `/v1` appended, or `/v1` removed when it was already there.
     The list is two entries maximum, always, so there is no candidate list to
     grow and no loop to write.
   - `alternativeBaseUrl()` returns `undefined` when there is nothing to try
     (the address is `/v1` and stripping it would leave nothing), which is what
     stops a caller retrying.
   - `isMissingRoute(status)` is `status === 404`, and nothing else. 401 and 403
     mean the key was refused, 429 means busy, 5xx means a server failure, a
     timeout means the server is alive and slow. None of them mean "wrong
     address", and retrying any of them would just double a request that had a
     different reason to fail.
   - `/api`, `/openai` and `/api/v1` are **never** tried. Guessing more paths is
     not a fix; it is the bug with more requests. A test asserts this
     (`base-url.test.ts`: "never offers /api, /openai or /api/v1").

2. **The retry lives in `getWithTolerance`, and only on GETs.**
   `packages/core/src/model/openai-client.ts` has one function that does the
   trying, `getWithTolerance(transport, path, bases, signal, timeoutMs, resolved)`.
   It walks the candidate list, records the address that answered in the shared
   `resolved` slot, returns immediately on any non-404, and returns the second
   response as-is when the alternative 404s too — so **two requests maximum,
   always**. `listModels` and `detectContextSize` go through it. `postChat` and
   `stream` do not, and a test pins that ("does NOT retry a chat completion on a
   404 (decision 003 is untouched)"): a chat request is never re-sent at another
   address, because that is the duplicate-output risk decision 003 exists to
   prevent. A GET that 404s generated nothing, so the risk does not exist there.

3. **The address arithmetic lives in its own module, in the core.**
   `base-url.ts` is new because `openai-client.ts` is already past the
   300-400-line guidance, and it is in `packages/core` because the UI may not
   fetch. The module also owns `stripTrailingSlash`, which the `/props` probe
   already needed, so the two derivations cannot drift: `http://x/v1/` and
   `http://x/v1` are one address, and probing both would be the second retry the
   requirement forbids.

4. **`resolvedBaseUrl` is probe output, on the connection STATE only.**
   `connectionStateSchema.resolvedBaseUrl` is optional and is set **only when it
   differs from the address asked for** (`agent-service.ts`, `reachableState`).
   Absent therefore means "the address you typed is the one in use", which is the
   common case, and the form says nothing rather than repeating the address back
   at the user. It is deliberately **not** on `connectionConfigSchema` or
   `persistedConfigSchema`: there is no field for a probe to write into, so no
   code path can persist a discovered address on its own. This is decision 005's
   rule (detected values are never persisted) applied to addresses.

5. **"Persist the form that worked" is an explicit Save, not an auto-save.**
   The form adopts the resolved address into the Base URL field the moment the
   probe reports it, shows `Using <url>`, and **saves nothing**. Only the Save
   button writes, and what it writes is whatever the field holds — which, after a
   successful test, is the address that answered.
   The justification, in the order it mattered:
   - Stage 1.6 item 1 exists precisely to keep "Test connection" side-effect
     free. An auto-save would undo it: pressing Test would write the settings
     file.
   - The user asked to _test_, not to persist. A test that silently changed saved
     settings is the same class of surprise as a detected context size being
     written into the config.
   - The field is visible and editable. Correcting it in place is the whole of
     the "remember what worked" behaviour, and the user can see and undo it
     before saving; an invisible write cannot be reviewed.
   - Cost of being wrong is asymmetric and small: if the user does not press
     Save, the next probe resolves again in one extra request. If an auto-save
     were wrong, it would have written a config the user never chose.

6. **The adoption is guarded by the address the probe was SENT for.**
   `SettingsForm` stamps `testedFor` when Test is pressed and adopts only while
   the field still holds that address, so a slow answer from an older probe can
   never overwrite what the user has typed since. Typing in the field retires
   the visible line as well.

7. **The probe and the model list share one resolution record.**
   `resolved` is a single slot on the client instance, written by
   `getWithTolerance` and read by `resolvedBaseUrl()`. `listModels` and
   `detectContextSize` both write into it, so the address reported for the model
   list and the one shown beside the field cannot disagree (requirement 5).
   `detectContextSize` keeps its own candidate order — root first, because that
   is where llama.cpp serves `/props` — and passes each candidate through
   `getWithTolerance` singly, so it still makes at most two requests per
   location and never more.

8. **The fake server can serve one alias only.**
   `scripts/e2e-fake-server.ts` gains `RouteMode = 'both' | 'v1' | 'root'`,
   `--routes` / `KLEIO_E2E_ROUTES`. `both` stays the default so every existing
   end-to-end run is unchanged, but `both` **cannot express this bug**: with both
   aliases always served, a client that never resolved anything passes every
   test. An unrecognised value is an error, not a silent default, because a typo
   in `--routes root` must not quietly run in `both` mode where the behaviour
   under test is invisible.

## Alternatives considered and rejected

- **Retry on any 4xx, or on any failure at all.** Broader, and wrong: a 401 is
  not a wrong address, and a doubled request on a busy server makes the busy
  server busier. Rejected.
- **A candidate list of common prefixes (`/v1`, `/api`, `/openai`, `/api/v1`).**
  Turns one predictable retry into a guessing engine with up to eight requests
  per probe, and hides which address was used behind a search. Rejected; the
  tests assert the list stays two long.
- **Resolve in the UI** (fetch `/models` from the renderer to find the right
  base). Forbidden by DESIGN.md §3 — `ui` imports `protocol` only — and it would
  duplicate the resolution rule outside the core, where the client that actually
  makes the request cannot see it. Rejected.
- **Persist `resolvedBaseUrl` on the connection config as a separate field,** so
  the resolution survives a restart without a Save. It puts a probe's discovery
  on the same schema as a user's choice, which is the ambiguity decision 005 was
  written to remove, and it makes the settings file lie about what the user
  typed. Rejected.
- **Auto-save on a successful probe.** Justified against in Decision 5. Rejected.
- **A "remember this address" button.** Explicit, but it adds a control for
  something the user did not ask for and the form can already do: the field is
  corrected and the line says so, and Save is the existing explicit act.
  Rejected as ceremony.
- **Retry the chat request too, on a 404.** Decision 003's boundary. A re-sent
  completion can duplicate output once the server has started producing; a
  probe cannot. Rejected, and pinned by a test.

## Consequences

- Worst case for a failing probe is **four requests**: `/models` twice, then
  `/props` twice. Two per location, never more, and a 404 on the second is the
  end of it.
- `resolvedBaseUrl` is optional on `connectionStateSchema`, so every existing
  sender and every existing test is unchanged; `'resolvedBaseUrl' in state` is
  false in the common case, which is what the form reads.
- The settings form gained two lines under Base URL: `Using <url>` (only when
  the core had to move) and the fixed `Example: http://localhost:8888/v1`.
- `openai-client.ts` grew by the size of `getWithTolerance` and nothing else;
  the arithmetic is in `base-url.ts` (85 lines) so the growth is contained.
- **Not verified in this environment:** a real Unsloth Studio server, and the
  real GUI. The sandbox cannot drive Electron's window, so the resolution is
  proven against two real `node:http` servers that serve one alias each, the
  in-repo fake server in both restricted modes, and stubbed fetches — not against
  a live server, and not by clicking through the app.
