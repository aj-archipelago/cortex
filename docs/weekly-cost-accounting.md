# Weekly cost accounting

REST generation supports a configurable per-key, seven-day estimated-cost
allowance. Set `CORTEX_DEFAULT_WEEKLY_COST_USD` to a nonnegative amount or
`unlimited` in Cortex and Concierge. The default is unlimited; per-key overrides
take precedence. Policy edits and deployments preserve each
key's anchor and accumulated spend.

Only provider-reported token counts enter the allowance counter. Input, output,
cache creation, and cache reads use their configured prices. Dated OpenAI model
names use the configured base model's prices unless an exact snapshot price exists.
The existing conservative pricing fallback still applies to reported tokens whose
model or rate is unknown.

Responses API terminal events include `response.incomplete` as well as completed,
done, failed, and cancelled responses. Usage in those events is recorded once;
the original event and status are forwarded unchanged.

When execution ends without a usage report, Cortex emits
`weekly_cost_usage_missing` with the request ID, model, route,
stream flag, and HTTP status. It does not turn request bodies, base64 media, SSE
framing, response bytes, or maximum context capacity into token charges. The event
contains no request content or credential. A later provider usage report can still
be recorded. Requests without provider usage can therefore be unmetered; this is
an approximate spending guard, not invoice accounting or an absolute spend ceiling.

The allowance's Redis admission fallback, snapshot lag, and possible
loss of outage debits remain unchanged. Missing-usage warnings and budget-storage
degradation are separate events. The dashboard's fallback count now reflects
pricing fallbacks for reported usage; historical synthetic debits remain in the
current counters until their normal weekly reset. Upgrades do not reset counters or reconcile historical charges.

## Gemini Argon and Carbon cache pricing

Cortex uses the configured global Vertex list prices. Starting January 12, 2027 (UTC), one million ordinary input tokens cost $4, cache writes $5, and cache reads $0.20. The counts are separate. Output includes thinking tokens at $20 per million. Account-specific credits, including Google's 2026 promotion, are reconciled in Cloud Billing.

Vertex currently reports read tokens inside the prompt count. Its published response schema omits the number of implicit cache writes. After the pricing change, when a response omits that count, the weekly limit charges the known input amount and flags the debit as incomplete through its existing pricing-fallback indicator. Only a measured write bucket incurs the premium. The usage portal and offline log report show the known subtotal as partial. A reported zero or a successful native generation with caching explicitly off and no hits has no write premium.

At these prices, each million cache writes adds $1 and each million reads saves $3.80 compared with ordinary input. A workload breaks even at roughly 263,158 read tokens per million writes. Count tokens by workload when deciding whether to send `cacheControl.mode` set to `off` from January 12.
