# Native REST passthrough

Native provider responses are relayed as bytes through Node's `Readable.pipe()`.
The downstream writable controls backpressure. SSE comments, event IDs, retry
fields, unknown events, multiline data, line endings, and UTF-8 chunk boundaries
are not reconstructed. This also applies to JSON and provider error bodies.

## Route audit

| REST route | Native provider types | Response transport |
| --- | --- | --- |
| `/v1/responses` | `OPENAI-RESPONSES` | Shared byte relay |
| `/v1/messages` | `CLAUDE-ANTHROPIC`, `CLAUDE-3-VERTEX`, `CLAUDE-4-VERTEX` | Shared byte relay |
| `/v1/chat/completions` | `OPENAI-CHAT`, `OPENAI-VISION`, `OPENAI-REASONING-VISION`, `KIMI-CHAT` | Shared byte relay |
| `/gemini/v1beta/models/{model}:generateContent` and `:streamGenerateContent` | Registered Gemini aliases with model endpoints | Shared byte relay |
| `/v1/completions` | None | Existing pathway conversion |
| Cross-provider fallbacks on the three native-capable routes | Other model types | Existing protocol conversion |
| Generic pathway routes and `/v1/models` | None | Cortex-generated responses |

All four native handlers use `server/rest/nativePassthrough.js`. There is no
remaining parser-driven native relay in `restUtils.js`. The conversion routes
retain their existing behavior because their upstream speaks another protocol.

See [Antigravity setup and Gemini routes](antigravity.md) for native Gemini clients.

## HTTP and request behavior

Upstream status, status text, and end-to-end response headers are preserved.
Hop-by-hop headers, including headers named by `Connection`, are excluded; Node
supplies framing for the downstream connection. Axios decompression, redirects,
JSON response parsing, and caching are disabled. A provider 429 remains a 429
with its original body and retry headers, even when the caller requested streaming.

Requests still use Cortex model aliases, selected endpoint credentials, and the
existing provider limiter. Client protocol feature headers (`anthropic-version`,
`anthropic-beta`, `openai-beta`), accept/encoding preferences, idempotency keys,
and client request IDs are forwarded; configured endpoint headers take priority.
Cortex credentials are not sent upstream. JSON request bodies are serialized
after alias/provider adaptation, so request wire formatting is not preserved.

For metered Chat Completions streams, `stream_options.include_usage` defaults to
true only when unspecified. An explicit false is respected; absent provider
usage then produces a missing-usage diagnostic without an estimated debit.

Vertex retains its existing request adapter: it uses `rawPredict` or
`streamRawPredict`, moves model selection into the URL, supplies the Vertex
Anthropic version and GCP credentials, and removes unsupported
`context_management`, `output_config`, and extended system cache-control fields.
Direct Anthropic requests do not use those compatibility transformations.

## Observation and accounting

`nativeUsageObserver.js` observes buffers after they are written downstream.
It parses on later event-loop turns, processing at most 64 KiB per turn. The
pending byte queue is capped at 2 MiB and 4,096 buffers; decoded event/document
storage is separately capped at 2,097,152 UTF-16 code units. Oversized SSE events
are skipped until the next event boundary. Queue overflow, unsupported encoding,
or observer exceptions disable observation and are recorded in diagnostics.
None of these conditions pauses or changes the relay. Compressed content is
decoded only in the observer; original compressed bytes reach the client.

Only provider-reported usage on successful HTTP responses is recorded, with
existing once-only accounting. HTTP completion does not await observation,
Mongo, Redis, or the debit journal. Missing-usage reporting waits for the bounded
observer to finish so deferred parsing does not create false missing reports.
Observer overflow or process death before observation/durable accounting can
still lose usage; these paths do not invent charges.

There is no fixed budget storage wait or SSE-event buffering on the forwarding
path. The existing provider limiter may still queue requests, and Vertex may
need an auth token before contacting its provider. Observation uses some CPU on
the same process; asynchronous work is not a claim of zero CPU cost.

## Disconnect behavior and diagnostics

Client disconnects abort upstream work, including while queued, during auth,
before upstream headers, and during streaming. A queued cancelled job checks
cancellation before it can start a provider request. The existing 10-minute
upstream timeout remains.

Before upstream headers, transport/setup failures return HTTP 502 (504 for a
timeout). After headers, upstream transport failure destroys the downstream
response. A clean upstream EOF is relayed as EOF. Cortex does not insert error
events, fabricate completion, retry partial generations, or silently opt into
background/resumable generation.

One `native_passthrough_finished` event records request/provider IDs, model,
status, byte count, terminal event, observation health, and close direction.
Outcomes distinguish `completed`, `upstream_terminal_error`,
`upstream_http_error`, `upstream_error`, `upstream_request_error`,
`downstream_closed`, and `upstream_eof_without_terminal`. If observation was
incomplete, EOF is `upstream_eof_unverified` instead of asserting a missing event.
Timing fields measure from handler entry: limiter admission, upstream headers,
first forwarded body bytes, first observed event, and total HTTP duration. The
observed-event time includes deferred observer scheduling. Logs exclude bodies,
credentials, full endpoint URLs, and provider error messages.

These fixes remove known Cortex transport defects. They do not establish that
Cortex caused the production `stream disconnected before response.completed`
incidents. Transparent recovery after partial output needs provider-supported
resumption; replaying a foreground generation can duplicate output or tool calls.

## Local verification

Gemini route and authentication checks are in `tests/quick/gemini_passthrough.test.js`.

`tests/quick/native_passthrough.test.js` uses actual registered routes between
isolated local HTTP servers, with no model calls. It covers every native provider
type, partial events, exact bytes, protocol headers, JSON, compression, provider
errors/redirects, cancellation phases, transport reset, EOF, backpressure, usage
defaults, and observer/accounting failure. Related weekly-budget tests check
once-only settlement; focused vendored REST tests check conversion regressions.
The concurrency regression runs 24 large, randomly fragmented streams together
for each native route while accounting promises remain unresolved. It verifies
exact bytes, one usage report and one terminal diagnostic per request, and
cancellation-listener cleanup.
