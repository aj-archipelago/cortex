# Search quota failover

Google CSE remains the primary provider. A Google daily or minute quota rejection
routes the same first-page web search to the existing Foundry search agent. This
applies at the Google model adapter, including direct `google_cse` callers such as
Source Q&A. The separate `SearchInternetBing` tool does not need to be enabled.

Daily quota failures open a shared Redis circuit until the next midnight in
`America/Los_Angeles`, including daylight-saving changes. Minute quota failures
open it for 60 seconds. The first request after that time obtains a 30-second
shared recovery lease and tries CSE once, with caches bypassed and a 15-second
HTTP timeout. Other requests continue through Foundry during the probe. Success
restores Google; a daily-quota recovery failure waits another minute before
probing. A minute-quota probe that discovers daily exhaustion waits until the
daily reset. Redis stores only hashed credential scope and quota timestamps;
an unavailable Redis connection falls back to a circuit in each process.

Google quota errors are never immediately retried. Ordinary Google transient
errors have at most two attempts. Foundry search has one attempt and a 60-second
HTTP timeout, with speculative duplicate requests disabled. Cancellation and
unrelated errors do not trigger a new paid-provider call. Provider health checks
continue to report Google's own state.

The existing Foundry agent, model and deployed settings are retained. Results
are mapped back to the CSE `items` contract and then the existing `SearchResponse`
contract. Source citations and fallback metadata are preserved; results without
HTTP(S) source URLs are rejected. Language and search constraints are passed to
Foundry; site inclusion/exclusion is also checked on returned URLs. Other
constraints are best-effort agent instructions. Image search, later pages and
an explicitly overridden CSE engine return an unsupported-fallback error rather
than silently changing the search. They recover with Google.

`search_provider_route` logs contain request/root IDs, provider, quota reason and
the next Google probe time, without query text. A `recovered: true` Google event
identifies successful failback. The normalized tool response exposes
`searchProvider`, `searchFallback` and `citations` when fallback was used.

Validation covers real HTTP-executor retry suppression, shared-circuit recovery,
Pacific reset boundaries, source normalization, cancellation and Foundry failure.
The circuit Lua operations were also exercised against an isolated Redis server.

This hotfix does not add account budgets or enable additional result caching.
Those controls should follow with account/root-workflow attribution and usage
measurements; a failover by itself does not bound spend from unique queries.
