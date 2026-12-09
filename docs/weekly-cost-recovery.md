# Weekly cost accounting recovery

Admission checks only local memory. It never waits for Mongo, Redis, or a
deadline, including on cold starts and expired policies. It enforces the last
known cap against locally known spend and pending completion charges. An unknown
policy starts with the default local allowance and defers selecting the period
until the real policy is loaded.

Shared reads run after the request continues. Each key has one refresh in
flight, with at least five seconds between completed refreshes and a maximum of
four concurrent refreshes per instance. The five-second background tick also
refreshes keys used in the past minute. Policy reads retain their 60-second
cache and refresh during its final 20 seconds. Denied requests trigger refresh
too, so a cap increase or reset can unblock them. The old
`COST_LIMIT_ADMISSION_TIMEOUT_MS` and `COST_LIMIT_COLD_ADMISSION_TIMEOUT_MS`
settings no longer affect admission.

Enforcement is eventually consistent: a cold instance or a stale snapshot may
admit work beyond a cap until it learns the shared state. Other replicas' spend
normally propagates on the refresh cycle; policy changes follow the policy
cache. During an outage, local enforcement continues without waiting for shared
storage. Configured caps, pricing, reset anchors and historical usage are unchanged.

Completions are recorded independently of admission health. Each provider usage
report has a stable debit identity in `api_key_cost_debits`. Mongo persistence
precedes the Redis increment. App Service also journals the debit under
`/home/data/cortex-budget-outbox/<namespace>/` before inserting it, retaining
work across Mongo outages and process restarts. `COST_LIMIT_OUTBOX_DIR` overrides
that directory; outside App Service the default is Mongo-only durability.
The response stream does not await this work. A process killed before its first
durable write can still lose that completion; missing provider usage is reported
without inventing charges.

Redis receipts make increment retries idempotent. A Mongo checkpoint stores its
absolute total and outstanding receipt identities atomically. Revision guards
reject incompatible snapshots after Redis loss. The queue is acknowledged only
after checkpointing. At 1,000 outstanding receipts per period, more debits wait
in the queue until the next checkpoint. Recovery runs every five seconds, with
one shared queue poller. Failed events are deferred for 30 seconds so other
keys can progress. Pending Mongo events do not expire; completed records retain
duplicate protection for 90 days. Receipts expire 90 days after the budget week.

## Deployment checks

- Deploy the same scoped change to dev, then main's blue and staging slots.
- Confirm the configured Redis database uses `NoEviction`. Independent receipt
  eviction while a counter survives is unsupported. Do not clear individual
  receipt keys during operations.
- Verify the app can write its persistent journal and create the Mongo indexes:
  `{ state: 1, createdAt: 1 }` and TTL `{ expiresAt: 1 }` (0 seconds).
- Inside each target slot's deployed package, run
  `node scripts/verify-weekly-cost-recovery.js`. This uses synthetic usage and a
  unique non-authenticating key ID, then deletes only its own records and keys.
- Verify blue health and the deployed artifact before swapping; verify
  production afterward. Check normal Responses traffic separately.

## Monitoring and rollback

`weekly_cost_budget_refreshed` reports background refresh duration; this is not
request delay. Refresh failures produce rate-limited warnings with their stage.
`weekly_cost_admission_degraded` is no longer emitted because admission has no
shared-service deadline. `weekly_cost_recovery` reports examined events and local/unpersisted
backlog. Also inspect the count and oldest `createdAt` of Mongo `state: pending`
events and retained journal files. Warning logs are throttled and cannot be
used as a count of affected requests.

During rolling deployment, old workers can continue using the existing v2
counters. Preserve those counters. If an old worker's Mongo snapshot is ahead
of the new debit checkpoint **and Redis is lost**, recovery reports
`BUDGET_LEGACY_CHECKPOINT_AHEAD` and retains pending debits. An operator must
reconcile that period from the retained counters/usage evidence; automatic
replay cannot determine which new debits the old snapshot already included.
Do not reset customer anchors or overwrite totals to clear this condition.

For a code rollback, retain the new checkpoint/debit collections and journal.
Old code cannot drain the queue: keep a compatible recovery worker running or
restore this version before clearing Redis. Do not roll back by deleting the
new data. This release performs no historical charge reconstruction.

This addresses budget latency and accounting loss. It does not establish the
cause of streams ending before `response.completed`.
