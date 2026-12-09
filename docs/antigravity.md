# Antigravity through Cortex

Use the Cortex host for your intended environment, an existing Cortex API key,
and a registered Gemini alias such as `gemini-4-neon`:

```sh
export GEMINI_API_KEY="<Cortex API key>"
export GOOGLE_GEMINI_BASE_URL="https://<Cortex host>/gemini"
agy --settings '{"modelProvider":"gemini"}' --model gemini-4-neon
```

`--settings` applies to this CLI session. To persist the provider choice, set
`modelProvider` to `gemini` in `~/.gemini/antigravity-cli/settings.json`. The
Gemini API-key mode supports a custom endpoint; Google-account sign-in uses a
different service. See [Antigravity authentication](https://antigravity.google/docs/install?tab=cli).

The Google Gen AI SDK can use the same base URL:

```js
const client = new GoogleGenAI({
    apiKey: process.env.CORTEX_API_KEY,
    httpOptions: { baseUrl: 'https://<Cortex host>/gemini', apiVersion: 'v1beta' },
});
```

For Gemini 3.8 Flash, pass `gemini-flash-38` as the SDK's `model`. For stable
Gemini 3.1 Flash Lite, use `gemini-flash-lite-31`. If a model returns 404,
list the catalog with the same Cortex key and base URL. The `name` field gives
the registered alias and `baseModelId` identifies the upstream model.

Supported routes under `/gemini/v1beta`, `/gemini/v1`, and `/v1beta`:

- `GET /models` and `GET /models/{alias}` return the registered Gemini catalog.
  Listing accepts `pageSize` and the returned `pageToken`.
- `POST /models/{alias}:generateContent` returns provider JSON unchanged.
- `POST /models/{alias}:streamGenerateContent` relays provider SSE unchanged.
- `POST /models/{alias}:countTokens` returns the provider count, without a
  generation debit. The Developer API's `generateContentRequest` wrapper is
  flattened for Vertex, with the configured provider model substituted.

The dedicated `/gemini` namespace supports a Gemini-format model list at both
API versions while `/v1/models` retains its OpenAI format. Only configured
Gemini REST aliases are routed; arbitrary provider URLs or projects are not
accepted. The selected endpoint determines the upstream API version and model.

Gemini clients authenticate with `x-goog-api-key`, or `key` on the Gemini
namespace. Existing Cortex/Bearer authentication also works. These are Cortex
keys: the relay obtains Vertex credentials from the configured service account,
or uses configured endpoint credentials for a direct Gemini API endpoint.
Caller credentials and billing-project headers never go upstream.

Native generation bypasses the Cortex prompt and model adapters. Contents,
tools, function responses, thought signatures, thinking and sampling settings,
and unknown body fields remain intact. An explicit body model is mapped to the
selected endpoint, just like the URL model. Vertex may reject features it does not
support; provider errors are relayed as received. This surface does not expose
Google's Files, explicit cache management, Interactions, batch or Live APIs.

Generation uses the existing endpoint limiter and weekly cost admission.
The observer records the last provider usage snapshot once, including thinking
tokens as output and separating cached from uncached input. Missing usage
produces a diagnostic, not an invented token count. Usage observation never
buffers or rewrites the relayed stream. See [native transport details](native-rest-passthrough.md).
