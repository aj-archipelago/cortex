import { createDecipheriv, createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { decrypt, encrypt } from './crypto.js';
import { sections, promptSections, recentFacts, contextualView } from './assistantMemoryRecords.js';

const fields = [...sections, 'memoryVersion', 'memoryContext', 'savedContext'];
// Redis and the historical writer store UTF-8. Replacing invalid bytes with
// U+FFFD would silently change a damaged note on the next edit or protection.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const hash = (value) => createHash('sha1').update(value).digest('hex');
function fingerprint(raw, view = false) {
    return hash(
        raw
            .map((value) => {
                if (value == null) return '-';
                const tag = view && /^[a-f0-9]{24}:[a-f0-9]{32}:/i.exec(value.slice(0, 58));
                return tag ? tag[0] + Buffer.byteLength(value) : hash(value);
            })
            .join('|')
    );
}

// Archive operations compare all canonical bytes, including old-writer changes.
// A cache hit transfers the small encrypted view. SHA1 here is a change detector;
// authenticated encryption and the credential-scoped cache protect the contents.
// A GCM record's tag authenticates its complete plaintext. Two legitimate
// Keyv writes have fresh IVs/tags. On chat hits serve only the previously
// authenticated projection; never use its stamp to authorize an archive write.
// Older formats have no authenticated header, so inspect all their bytes.
const readLua = [
    'local digests = {}',
    'local n = #KEYS-2',
    'local epoch = redis.call("HGET",KEYS[n+2],"epoch") or "0"',
    'for i=1,n do local k=KEYS[i]',
    ' local head = ARGV[2]~="archive" and redis.call("GETRANGE",k,0,57)',
    ' if head and #head==58 and string.sub(head,25,25)==":" and string.sub(head,58,58)==":" and string.match(head,"^%x+:%x+:$") then',
    '  digests[i]=head..redis.call("STRLEN",k)',
    ' else',
    '  local v=redis.call("GET",k)',
    '  digests[i]=v and redis.sha1hex(v) or "-"',
    ' end',
    'end',
    'local rev = redis.sha1hex(table.concat(digests,"|"))',
    'if ARGV[2]=="fill" then',
    ' if rev==ARGV[1] then redis.call("SET",KEYS[n+1],rev..ARGV[3],"EX",86400) end',
    ' return {rev}',
    'end',
    'if rev == ARGV[1] then return {rev} end',
    'if ARGV[2]=="view" then local value=redis.call("GET",KEYS[n+1]); if value and string.sub(value,1,40)==rev then return {rev,false,string.sub(value,41),epoch} end end',
    'return {rev, redis.call("MGET", unpack(KEYS,1,n)),false,epoch}',
].join('\n');

const commitLua = [
    'local n = #KEYS-4',
    'if redis.call("EXISTS",KEYS[n+4])==1 then return redis.error_reply("Memory writes paused for maintenance. Retry after the rollout.") end',
    'local epoch = redis.call("HGET",KEYS[n+3],"epoch") or "0"',
    'if ARGV[3]~="" and redis.call("HEXISTS",KEYS[n+3],ARGV[3])==1 then return 2 end',
    'if ARGV[4]~="" and ARGV[4]~=epoch then return 0 end',
    'local digests = {}',
    'for i=1,n do local v=redis.call("GET",KEYS[i]); digests[i]=v and redis.sha1hex(v) or "-" end',
    'if redis.sha1hex(table.concat(digests,"|")) ~= ARGV[1] then return 0 end',
    // Validate the Keyv namespace set before the first mutation.
    'local t=redis.call("TYPE",KEYS[n+1]).ok',
    'if t ~= "none" and t ~= "set" then return redis.error_reply("Invalid memory namespace") end',
    'for j=6,#ARGV,2 do',
    ' local key=KEYS[tonumber(ARGV[j])]',
    ' redis.call("SET",key,ARGV[j+1],"KEEPTTL")',
    ' redis.call("SADD",KEYS[n+1],key)',
    'end',
    'if ARGV[2] ~= "" then redis.call("SET",KEYS[n+2],ARGV[2],"EX",86400) else redis.call("DEL",KEYS[n+2]) end',
    'if ARGV[3]~="" then redis.call("HSET",KEYS[n+3],ARGV[3],"1") end',
    'if ARGV[5]~="" then redis.call("HSET",KEYS[n+3],"epoch",ARGV[5]) end',
    'return 1',
].join('\n');

function checkedKey(key) {
    if (!key) return null;
    if (!(typeof key === 'string' && (/^[a-f\d]{64}$/i.test(key) || Buffer.byteLength(key) === 32))) {
        throw new Error('Invalid memory encryption key.');
    }
    return key;
}
const ciphertext = (value) => typeof value === 'string' && /^(?:[\da-f]{24}|[\da-f]{32}):/i.test(value);
export function openMemoryCiphertext(value, key) {
    if (!key) throw new Error('Memory decryption key required.');
    const parts = value.split(':');
    const body = parts.at(-1);
    const gcm = parts.length === 3 && /^[a-f0-9]{24}$/i.test(parts[0]) && /^[a-f0-9]{32}$/i.test(parts[1]);
    const cbc =
        parts.length === 2 && /^[a-f0-9]{32}$/i.test(parts[0]) && body.length > 0 && body.length % 32 === 0;
    // Node decodes hex natively and stops at the first malformed byte. A
    // length check rejects truncated/invalid input without a JS regex scan.
    if (!(gcm || cbc)) throw new Error('Malformed encrypted memory.');
    const payload = Buffer.from(body, 'hex');
    if (payload.length * 2 !== body.length) throw new Error('Malformed encrypted memory.');
    try {
        const secret = key.length === 64 ? Buffer.from(key, 'hex') : key;
        const decipher = createDecipheriv(
            gcm ? 'aes-256-gcm' : 'aes-256-cbc',
            secret,
            Buffer.from(parts[0], 'hex')
        );
        if (gcm) decipher.setAuthTag(Buffer.from(parts[1], 'hex'));
        return utf8.decode(Buffer.concat([decipher.update(payload), decipher.final()]));
    } catch {
        throw new Error('Memory authentication failed.');
    }
}
function seal(value, key) {
    const sealed = encrypt(value, key);
    if (!sealed || !ciphertext(sealed)) throw new Error('Memory encryption failed.');
    return sealed;
}

function unpack(raw, key, service) {
    if (raw == null) return { value: undefined };
    const outer = ciphertext(raw);
    const json = outer ? openMemoryCiphertext(raw, service) : raw;
    let envelope;
    try {
        envelope = JSON.parse(json);
    } catch {
        throw new Error('Invalid memory storage envelope.');
    }
    if (!envelope || !Object.hasOwn(envelope, 'value')) throw new Error('Invalid memory storage envelope.');
    if (envelope.expires != null && (!Number.isFinite(envelope.expires) || envelope.expires <= Date.now())) {
        throw new Error('Memory storage expiry requires reconciliation.');
    }
    const inner = ciphertext(envelope.value);
    let value = inner ? openMemoryCiphertext(envelope.value, key) : envelope.value;
    if (envelope.assistantMemoryEncoding === 'json-string-v1') {
        if (!inner) throw new Error('Invalid memory string encoding.');
        try {
            value = JSON.parse(value);
        } catch {
            throw new Error('Invalid memory string encoding.');
        }
        if (typeof value !== 'string') throw new Error('Invalid memory string encoding.');
    }
    return { value, plaintext: !outer && !inner, envelope };
}

function pack(value, key, service, envelope) {
    if (!service && !key) throw new Error('Memory encryption key required.');
    // Old Keyv readers JSON-decode the decrypted inner value. Escaping lone
    // UTF-16 surrogates preserves historical JSON strings through UTF-8 AES.
    const escapeString = key && typeof value === 'string' && /[\uD800-\uDFFF]/u.test(value);
    const text = typeof value !== 'string' || escapeString ? JSON.stringify(value) : value;
    const inner = key && value !== '' ? seal(text, key) : value;
    const next = { expires: null, ...envelope, value: inner };
    if (escapeString) next.assistantMemoryEncoding = 'json-string-v1';
    else if (next.assistantMemoryEncoding === 'json-string-v1') delete next.assistantMemoryEncoding;
    const json = JSON.stringify(next);
    return service ? seal(json, service) : json;
}

function savedObject(value) {
    if (typeof value !== 'string') return value;
    try {
        return JSON.parse(value);
    } catch {
        return value;
    }
}

export class AssistantMemoryStorage {
    constructor(keyv, serviceKey, { allowVolatile = false } = {}) {
        this.allowVolatile = allowVolatile;
        this.serviceKey = checkedKey(serviceKey);
        this.store = keyv.opts.store;
        this.namespace = keyv.opts.namespace;
        this.redis = this.store.redis;
        if (this.redis && !this.redis.assistantMemoryRead) {
            this.redis.defineCommand('assistantMemoryRead', { lua: readLua });
            this.redis.defineCommand('assistantMemoryCommit', { lua: commitLua });
        }
    }

    keys(scope) {
        if (typeof scope !== 'string' || !scope) throw new Error('Memory scope required.');
        return fields.map((field) => {
            const name = this.namespace + ':' + scope + (field === 'savedContext' ? '' : '-' + field);
            return this.redis ? this.store._getKeyName(name) : name;
        });
    }

    viewKey(keys) {
        return 'cortex:assistant-view:v1:' + createHash('sha256').update(JSON.stringify(keys)).digest('hex');
    }

    async read(keys, revision = '', mode = 'archive', value = '') {
        const derived = this.viewKey(keys);
        if (this.redis) {
            const [stamp, raw, prepared, epoch] = await this.redis.assistantMemoryReadBuffer(
                keys.length + 2,
                ...keys,
                derived,
                derived + ':receipts',
                revision,
                mode,
                value
            );
            if (epoch === undefined) return [stamp.toString()];
            return [
                stamp.toString(),
                raw?.map((bytes) => (bytes == null ? null : utf8.decode(bytes))),
                prepared?.toString(),
                epoch?.toString(),
            ];
        }
        if (!(this.store instanceof Map))
            throw new Error('Memory storage adapter does not support atomic updates.');
        const raw = keys.map((key) => this.store.get(key) ?? null);
        const rev = fingerprint(raw, mode !== 'archive');
        if (mode === 'fill' && rev === revision) this.store.set(derived, rev + value);
        if (mode === 'fill' || rev === revision) return [rev];
        const cached = mode === 'view' && this.store.get(derived);
        const epoch = this.store.get(derived + ':receipts')?.get('epoch') || '0';
        return cached && cached.startsWith(rev)
            ? [rev, null, cached.slice(40), epoch]
            : [rev, raw, null, epoch];
    }

    async commit(keys, revision, writes, prepared = '', receipt = '', epoch = '', nextEpoch = '') {
        const derived = this.viewKey(keys);
        if (this.redis) {
            const args = [...writes].flatMap(([index, value]) => [index + 1, value]);
            return this.redis.assistantMemoryCommit(
                keys.length + 4,
                ...keys,
                'namespace:' + this.namespace,
                derived,
                derived + ':receipts',
                'cortex:assistant-write-pause:' + this.namespace,
                revision,
                prepared,
                receipt,
                epoch,
                nextEpoch,
                ...args
            );
        }
        if (!this.allowVolatile) throw new Error('Durable memory storage is unavailable.');
        const receipts = this.store.get(derived + ':receipts') || new Map();
        if (receipt && receipts.has(receipt)) return true;
        if (epoch && epoch !== (receipts.get('epoch') || '0')) return false;
        if (fingerprint(keys.map((key) => this.store.get(key))) !== revision) return false;
        for (const [index, value] of writes) this.store.set(keys[index], value);
        if (prepared) this.store.set(derived, prepared);
        else this.store.delete(derived);
        if (receipt) receipts.set(receipt, '1');
        if (nextEpoch) receipts.set('epoch', nextEpoch);
        if (receipt || nextEpoch) this.store.set(derived + ':receipts', receipts);
        return true;
    }

    async snapshot(scope, contextKey, view = false) {
        const key = checkedKey(contextKey);
        const keys = this.keys(scope);
        for (let attempt = 0; attempt < 12; attempt++) {
            const [revision, raw, prepared, epoch] = await this.read(keys, '', view ? 'view' : 'archive');
            if (prepared) return { revision, prepared, epoch };
            const decoded = raw.map((value) => unpack(value, key, this.serviceKey));
            const archive = {};
            for (const [i, field] of fields.entries()) {
                const { value } = decoded[i];
                if (field === 'savedContext') continue;
                if (value != null && typeof value !== 'string')
                    throw new Error('Unsupported memory section format. Original retained.');
                archive[field] = value ?? '';
            }
            const saved = savedObject(decoded.at(-1).value);
            const old = saved?.memoryContext;
            if (old != null && typeof old !== 'string')
                throw new Error('Unsupported legacy memory format. Original retained.');
            archive.memoryLegacy = old ?? '';
            // Upgrade only unprotected values. Retain every byte of the logical
            // value and all envelope metadata. Never classify or clear old text.
            const writes = new Map();
            for (const [i, entry] of decoded.entries()) {
                if (!entry.plaintext || entry.value === '') continue;
                const protectedValue = this.serviceKey
                    ? seal(raw[i], this.serviceKey)
                    : pack(entry.value, key, null, entry.envelope);
                const roundtrip = unpack(protectedValue, key, this.serviceKey).value;
                const equal =
                    i === fields.length - 1
                        ? isDeepStrictEqual(savedObject(roundtrip), saved)
                        : roundtrip === entry.value;
                if (!equal) throw new Error('Memory encryption verification failed.');
                writes.set(i, protectedValue);
            }
            if (!writes.size) return { revision, archive, saved, keys, decoded, raw, epoch };
            if (view) {
                await this.snapshot(scope, contextKey); // protection uses a full-byte CAS
                continue;
            }
            await this.commit(keys, revision, writes);
        }
        throw new Error('Memory changed repeatedly. Retry.');
    }

    projectionKey(scope, key, revision) {
        // Bind the authenticated view to both encryption layers, the tenant,
        // the original record version, and the projection schema.
        return createHash('sha256')
            .update(
                JSON.stringify([
                    'assistant-view-v1',
                    this.namespace,
                    scope,
                    this.serviceKey,
                    key || null,
                    revision,
                ])
            )
            .digest('hex');
    }

    prepare(archive, saved, raw) {
        const sectionsForPrompt = promptSections(archive);
        if (!raw.slice(0, 6).some(Boolean) && !archive.memoryLegacy) {
            sectionsForPrompt[0] =
                'Created by Archipelago Cortex. Be a truthful, kind, professional colleague.';
            sectionsForPrompt[1] =
                'Adapt to the user’s communication style. Verify sources and quantitative answers, consider context and uncertainty, and never fabricate quotes or facts.';
        }
        const savedContext = { ...saved };
        delete savedContext.memoryContext; // the legacy block already has its own prompt slot
        return { savedContext, sections: sectionsForPrompt, recent: recentFacts(archive), cacheable: true };
    }

    sealView(view, scope, key, revision) {
        const json = JSON.stringify(view);
        if ((!key && !this.serviceKey) || Buffer.byteLength(json) > 65536) return '';
        return seal(json, this.projectionKey(scope, key, revision));
    }

    async preload(scope, key, query = '') {
        let state = await this.snapshot(scope, key, true);
        if (state.prepared) {
            const opened =
                (key || this.serviceKey) &&
                /^[a-f0-9]{24}:[a-f0-9]{32}:[a-f0-9]+$/i.test(state.prepared) &&
                decrypt(state.prepared, this.projectionKey(scope, key, state.revision));
            // Never accept legacy cleartext fallback as an authenticated view.
            if (opened && opened !== state.prepared)
                return { ...contextualView(JSON.parse(opened), query), epoch: state.epoch };
            state = await this.snapshot(scope, key);
        }
        const view = this.prepare(state.archive, state.saved, state.raw);
        const revision = fingerprint(state.raw, true);
        if (state.raw.some(Boolean)) {
            const sealed = this.sealView(view, scope, key, revision);
            // A late fill cannot resurrect a deleted note. The server checks
            // the source revision at publication. Cache fills are disposable.
            if (sealed) this.read(state.keys, revision, 'fill', sealed).catch(() => {});
        }
        return { ...contextualView(view, query), epoch: state.epoch };
    }

    // Generic prompt.saveResultTo fields share the old root with single-block
    // memories. Merge just the changed fields under the same full-byte CAS.
    async saveContext(scope, key, changes, original) {
        for (let attempt = 0; attempt < 12; attempt++) {
            const state = await this.snapshot(scope, key);
            const saved = state.saved ?? {};
            if (typeof saved !== 'object' || Array.isArray(saved))
                throw new Error('Unsupported saved context. Original retained.');
            for (const name of Object.keys(changes)) {
                if (name === 'memoryContext' || !isDeepStrictEqual(saved[name], original[name])) {
                    throw new Error('Saved context changed. Reload before saving.');
                }
            }
            const root = fields.length - 1;
            const sealed = pack({ ...saved, ...changes }, key, this.serviceKey, state.decoded[root].envelope);
            if (await this.commit(state.keys, state.revision, new Map([[root, sealed]]))) return;
        }
        throw new Error('Concurrent context update. Retry.');
    }

    async update(
        scope,
        key,
        transform,
        expectedRevision,
        { operationId, epoch, invalidateLearners = false } = {}
    ) {
        const receipt = operationId ? createHash('sha256').update(String(operationId)).digest('hex') : '';
        const ledger = this.viewKey(this.keys(scope)) + ':receipts';
        for (let attempt = 0; attempt < 40; attempt++) {
            const state = await this.snapshot(scope, key);
            if (
                receipt &&
                (this.redis
                    ? await this.redis.hexists(ledger, receipt)
                    : this.store.get(ledger)?.has(receipt))
            )
                return { previousRevision: state.revision, revision: state.revision, epoch: state.epoch };
            if (!expectedRevision && epoch && epoch !== state.epoch)
                throw new Error('Memories were edited during this turn. Search again before saving.');
            if (expectedRevision && expectedRevision !== state.revision)
                throw new Error('Memory changed. Reload before saving.');
            const next = transform(state.archive);
            const writes = new Map();
            let saved = state.saved;
            for (const [i, field] of fields.entries()) {
                let value = next[field];
                if (field === 'savedContext') {
                    if (next.memoryLegacy === state.archive.memoryLegacy) continue;
                    if (
                        state.saved != null &&
                        (typeof state.saved !== 'object' || Array.isArray(state.saved))
                    ) {
                        throw new Error('Unsupported saved context. Original retained.');
                    }
                    saved = value = { ...state.saved, memoryContext: next.memoryLegacy };
                } else if (value === state.archive[field]) continue;
                writes.set(i, pack(value, key, this.serviceKey, state.decoded[i].envelope));
            }
            if (!writes.size && !receipt && !invalidateLearners) {
                return { previousRevision: state.revision, revision: state.revision, epoch: state.epoch };
            }
            const destructive =
                invalidateLearners ||
                [...sections, 'memoryLegacy'].some(
                    (name) =>
                        state.archive[name] &&
                        next[name] !== state.archive[name] &&
                        !next[name].startsWith(state.archive[name] + '\n')
                );
            const raw = state.raw.map((value, index) => writes.get(index) ?? value);
            const nextRevision = fingerprint(raw, false);
            const version = fingerprint(raw, true);
            const sealed = this.sealView(this.prepare(next, saved, raw), scope, key, version);
            const nextEpoch = destructive ? randomUUID() : '';
            if (
                await this.commit(
                    state.keys,
                    state.revision,
                    writes,
                    sealed ? version + sealed : '',
                    receipt,
                    state.epoch,
                    nextEpoch
                )
            )
                return {
                    previousRevision: state.revision,
                    revision: nextRevision,
                    epoch: nextEpoch || state.epoch,
                };
            await new Promise((resolve) => setTimeout(resolve, Math.random() * (attempt + 1) * 2));
        }
        throw new Error('Concurrent memory update. Retry.');
    }
}
