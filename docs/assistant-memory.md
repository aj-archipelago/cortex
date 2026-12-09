# Assistant memory

Cortex keeps the existing Keyv memory records at their original addresses. Starting a chat reads an encrypted, prepared view of those records from Redis. Editing or searching memory opens the originals. As in Enntity Runtime, the source and its rebuildable view have separate lifetimes, and publication checks the source revision. The implementation requires no vector database, embedding service, or corpus rewrite.

## What changed

The previous preload fetched the saved context and five section values, decrypted them and filtered the complete sections on the response path. Explicit recall could invoke four model searches. Automatic learning ran in the background. A synthetic unchanged turn through the former manager and recall pathways produced six memory model prompts, 15 key-value reads and ten writes. The automatic work could compete for provider capacity while the answering model was running.

The new read starts once Cortex knows the authorized user and assistant, overlapping tool and file preparation. A Redis script validates the prepared view against all source keys in one round trip. The root assistant request reuses the result across model rounds. Writes prepare the next view in the same atomic commit. A missing, expired or invalid view is disposable and can be rebuilt from the original notes. The Redis view expires after 24 hours and is capped at 64 KiB of serialized plaintext before encryption. Larger projections can still be read directly.

The prompt includes every priority-one standing directive in full. Self and user priority-one sections and recent topics have separate size budgets. The model sees a small excerpt of historical single-block memory, recent facts and lexical matches from the latest user message. GraphQL text parts, native text parts and plain strings are supported. In OpenAI-compatible chat formats that may consume only the first system message, Cortex puts the memory instructions and notes into that message. Claude retains its separate prompt-cache boundaries. Provider context limits still apply to unusually large sets of standing instructions.

Search ranks original notes by distinctive terms, priority and date. English and Arabic text are normalized for lookup. A model can search with translations, browse by date, and page through a long note. Full archive search decrypts and scans the user's notes on demand. It costs more as the archive grows. An empty result is explicit. The assistant receives short references bound to the source note and the revision it searched.

The answering model uses StoreMemory to add, replace or forget a note. The tool returns the kind of change it committed. Each new model call supplies one action. Existing batch callers remain supported. Learning-disabled assistants may read existing memories, and a memory-disabled assistant receives neither memory tool. The answering model interprets the whole turn, including requests to keep information out of memory, before choosing a write. All saves wait for the durable write.

## Preservation and encryption

- Existing sections, duplicates, nonstandard lines, ordering, whitespace, Unicode, version strings and the old root's single-block memory remain authoritative. Loading an encrypted archive leaves its canonical bytes alone. Format upgrades and model-driven pruning have been retired. The old generated search summary is derived data. An explicit correction or deletion can invalidate it.
- New records use AES-256-GCM. Cortex authenticates GCM ciphertext and can still decrypt historical CBC records. CBC lacks an authentication tag. Invalid UTF-8, malformed records and decryption failures stop writes to the archive. At least one valid encryption key is required to persist content. Memory writes require durable Redis outside tests. When a service key is present, first access wraps a plaintext Keyv envelope byte for byte. With only a user key, Cortex verifies the recovered value before replacing it. Both paths compare the original revision and preserve the Redis expiry.
- The encrypted view is bound to its namespace, memory scope, credentials and source revision. For GCM records, warm reads compare IV, tag and byte length. A damaged body with the same header and length can therefore still serve its last authenticated projection. Full archive reads and mutations validate the body. Unsupported or corrupt canonical records are never regenerated from the projection.
- A write checks a full-byte revision. A receipt recorded in the same Redis script makes a retried tool call idempotent. Corrections and deletions advance a per-scope epoch. A learner that began before a deletion cannot reinsert the old note. The receipt ledger contains hashes and an epoch, grows with distinct tool writes and must survive with the source data. The expiring view can be discarded.
- The Concierge editor binds reads and writes to the signed-in user and selected assistant. Saving an edited snapshot requires its revision. Partial imports patch only supplied fields, and files with unknown fields are rejected. Historical JSON backups remain importable. Newly downloaded backups are encrypted with the account's key. Restoring them requires that same key. Memory text is available to the authorized UI and configured answering model while in use.
- Assistant requests bypass the generic model-response cache and shared search cache. HTTP debug logs omit their provider payloads. The stream logger omits assistant text, and an HTTP rejection that echoes a prompt is reduced to a generic error before it reaches the limiter and request logs. The local GraphQL contract test checks process output for synthetic note, reply and error canaries with debug logging enabled.

## Local qualification

All fixtures were synthetic. Twelve Redis tests covered 64 concurrent writers across two clients, authentication failures, historical encryption, plaintext protection, TTL preservation, invalid UTF-8, stale views, operation replay, and a byte-preserving dormant-record sweep. One test deleted the prepared view, saved an RDB and restarted Redis. It verified the exact encrypted bytes, read them with the old Keyv reader and replayed the write that had originally added a forgotten note. The note stayed deleted. The 127 Cortex unit and regression tests included 1,000 generated archives with duplicates and nonstandard text. The 62 Concierge tests covered encrypted backups, denied scopes, stale editor saves and exact successful saves. A scripted assistant searched for a note, corrected it and streamed the corrected value through a GraphQL subscription.

Before the after-reply rule was removed, the offline GPT-OSS-20B model passed all eight primary scenarios in two runs through the vendored GraphQL assistant and its tool loop. These covered explicit save, fresh-chat recall, incidental learning, English-to-Arabic recall, scope isolation, learning disabled, correction and forget. The checks for changes examined the archive after the reply. The CPU model spent 3.7 to 112 seconds per turn, including inference and tool use. These two runs cover one model and synthetic conversations.

Two additional holdouts placed an English and an Arabic note behind 1,000 newer entries. The test verified that neither identifier appeared in the prepared prompt. Search returned the original text in both cases. Initially the model changed both ASCII hyphens to nonbreaking hyphens in its answers. With a Markdown code span alongside the unaltered search result, the Arabic answer reproduced `NARJIS-36` exactly in the follow-up ordinary and streaming runs. The English example still failed both exact-output assertions. The saved `Hinoki-74` appeared as `Hinoki‑74` (U+2011). The test still requires an exact identifier and an unchanged archive. The editor and SearchMemory return the original spelling.

The table reports milliseconds to the first **content** received by a GraphQL subscription, p50 / p95. Each cell contains 35 local requests with alternating mode order after two warm-up rounds. The model returned a fixed SSE response over loopback. The historical comparison swaps in the previous six-read preload on the same agent. This isolates the read-plan difference and excludes provider inference, the former background manager, production network traffic and mixed-user load. The streaming dataset used one priority-one user fact and the remaining rows at priority three.

| User rows | Memory disabled | Legacy preload | Prepared view | First access |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 6.16 / 7.71 | 6.88 / 8.78 | 6.78 / 8.49 | 6.77 / 8.11 |
| 400 | 5.36 / 6.54 | 6.49 / 7.61 | 6.09 / 6.98 | 6.68 / 8.13 |
| 20,000 | 5.02 / 5.68 | 16.46 / 24.51 | 6.01 / 9.43 | 24.52 / 31.98 |

At 20,000 rows the warm median saving was 10.45 ms over legacy. The cold median cost an extra 8.06 ms over legacy. An earlier paired run on the same machine also favored the warm view (6.66 / 8.13 ms versus 17.67 / 31.71 ms). Small archives showed little difference. A first access has to decrypt and prepare the full archive, and an explicit model tool call adds another model round.

On a separate storage-only fixture of 20,000 rows across four sections, legacy preload was 21.31 / 25.50 ms and the shared view was 0.69 / 0.75 ms over 35 pairs. Ten first accesses after deleting the view measured 25.75 / 32.09 ms.

## Cutover and recovery

1. Rehearse on a restorable copy using the actual Keyv namespace, both encryption key formats in use, the deployment's Redis topology and persistence policy. Test a restore with the corresponding keys. The atomic scripts operate on multiple existing keys in one Redis database. Redis Cluster layouts that put these keys in different slots need separate qualification.
2. Audit dormant records with the existing Redis service encryption key. The command below prints counts only. An audit with unwrapped envelopes exits nonzero. Protection first audits the entire namespace, then wraps each original serialized Keyv envelope byte for byte under the service key, preserving TTL and existing inner user ciphertext. It compares before writing and never needs user keys. Rerun the audit after protection. Investigate every unreadable or racing record. The audit checks outer protection; individual user keys are needed to authenticate inner ciphertext. Pre-existing clear backups and logs require their own retention handling.
3. Before deploying Cortex, set `cortex:assistant-write-pause:<exact Keyv namespace>` to a unique rollout ID with Redis SET NX and no expiry. The commit script rejects mutations while this key exists. Old processes can still finish writes. Confirm all old memory managers, migration jobs and unguarded writers have drained, verify a fresh recovery point, then compare-and-delete the operator's rollout ID to enable new writes. Deploy Cortex before the paired editor. During the transition the revision requirement can reject an old editor's attempt to replace existing content. Verify personal and shared assistant isolation, learning off, exact correction and forget, and a fresh-chat recall with synthetic canaries.
4. If rollback is necessary, preserve source records, receipts, keys and writes since cutover. Stop writes during the handover. Old Keyv readers can read newly encrypted records with the same keys. Keep legacy automatic normalization and destructive consolidation disabled. Restoring a pre-cutover backup over the live namespace would lose later edits and could resurrect forgotten notes.

Run from the Cortex root in the intended isolated environment.

```sh
node scripts/protect-assistant-memory.mjs --audit EXACT_KEYV_NAMESPACE
node scripts/protect-assistant-memory.mjs --protect EXACT_KEYV_NAMESPACE
node scripts/protect-assistant-memory.mjs --audit EXACT_KEYV_NAMESPACE
```

The protection command reads STORAGE_CONNECTION_STRING and REDIS_ENCRYPTION_KEY from the environment. Remote connections require TLS. For reproducing local tests, use a clean environment, a synthetic model key and the repository's normal root test runner. The integration test starts its own Unix-socket Redis. The evaluation script starts its own private Redis and a fixed local responder or an offline CPU model.

```sh
NODE_ENV=test OPENAI_API_KEY=synthetic-test-key npm test -- cortex tests/unit/core/assistantMemory.test.js
OPENAI_API_KEY=synthetic-test-key CORTEX_TEST_LOCAL_REDIS=1 npm test -- cortex tests/integration/assistantMemory.redis.test.js
node scripts/eval-assistant-memory.mjs --contract
node scripts/eval-assistant-memory.mjs --stream-latency
MEMORY_EVAL_LLAMA_SERVER=/path/to/llama-server MEMORY_EVAL_GGUF=/path/to/model.gguf node scripts/eval-assistant-memory.mjs
MEMORY_EVAL_LLAMA_SERVER=/path/to/llama-server MEMORY_EVAL_GGUF=/path/to/model.gguf node scripts/eval-assistant-memory.mjs --archive
```
