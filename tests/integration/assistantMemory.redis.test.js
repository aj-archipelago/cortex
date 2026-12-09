import { protectNamespace } from '../../../../scripts/protect-assistant-memory.mjs';
import test from 'ava';
import { spawn } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { createCipheriv, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import Redis from 'ioredis';
import Keyv from 'keyv';
import KeyvRedis from '@keyv/redis';
import { AssistantMemoryStorage } from '../../lib/assistantMemoryStorage.js';
import { editNotes, memoryRows, promptSections, searchNotes } from '../../lib/assistantMemoryRecords.js';
import { encrypt, decrypt } from '../../lib/crypto.js';
import { processMemoryContent } from '../../pathways/system/entity/memory/sys_read_memory.js';

const service = randomBytes(32).toString('hex');
const user = randomBytes(32).toString('hex');
const other = randomBytes(32).toString('hex');
const now = '2026-09-06T12:30:00.000Z';
const local = process.env.CORTEX_TEST_LOCAL_REDIS === '1' ? test.serial : test.skip;
let dir, child, redis, db, store;
async function startPrivateRedis() {
    const socket = join(dir, 'db.sock');
    child = spawn(
        'redis-server',
        [
            '--port',
            '0',
            '--unixsocket',
            socket,
            '--unixsocketperm',
            '700',
            '--dir',
            dir,
            '--save',
            '',
            '--appendonly',
            'no',
        ],
        { stdio: 'ignore' }
    );
    const until = Date.now() + 5000;
    for (;;) {
        try {
            await access(socket);
            break;
        } catch {
            if (Date.now() > until) throw new Error('Private Redis failed to start');
        }
        await delay(10);
    }
    redis = new Redis({ path: socket, retryStrategy: () => null });
    db = new Keyv({
        store: new KeyvRedis(redis),
        namespace: 'test-cortex-context',
        serialize: wireEnvelope,
        deserialize: (raw) => JSON.parse(decrypt(raw, service)),
    });
    store = new AssistantMemoryStorage(db, service);
}
function wireEnvelope(envelope) {
    return encrypt(JSON.stringify(envelope), service);
}
async function stopPrivateRedis() {
    redis?.disconnect();
    if (child && child.exitCode === null && child.signalCode === null) {
        const done = once(child, 'exit');
        child.kill();
        await done;
    }
}
test.before(async () => {
    if (process.env.CORTEX_TEST_LOCAL_REDIS !== '1') return;
    dir = await mkdtemp('/tmp/cortex-memory-');
    await startPrivateRedis();
});
test.after.always(async () => {
    await stopPrivateRedis();
    if (dir) await rm(dir, { recursive: true, force: true });
});
const add = (scope, content, api = store) =>
    api.update(scope, user, (archive) => editNotes(archive, [{ content }], now));

local('a namespace cutover pauses every new writer while encrypted archives remain readable', async (t) => {
    const scope = 'cutover';
    const fence = 'cortex:assistant-write-pause:' + db.opts.namespace;
    await add(scope, 'Before cutover');
    const original = await redis.mget(...store.keys(scope));
    const operator = redis.duplicate();
    try {
        await operator.set(fence, 'test-cutover');
        t.regex((await store.snapshot(scope, user)).archive.memoryUser, /Before cutover/);
        await t.throwsAsync(add(scope, 'During cutover'), { message: /paused for maintenance/ });
        t.deepEqual(await redis.mget(...store.keys(scope)), original);
        await operator.del(fence);
        await add(scope, 'After cutover');
        t.regex((await store.snapshot(scope, user)).archive.memoryUser, /After cutover/);
    } finally {
        await operator.del(fence);
        operator.disconnect();
    }
});

local(
    'old Keyv round-trip retains order, duplicates, malformed lines, CRLF, pipes, Unicode, whitespace, old root and unrelated metadata',
    async (t) => {
        const scope = 'original';
        const raw = [
            '  ',
            '1|' + now + '|قهوة ☕ | editorial',
            '',
            'nonstandard without pipes\\u0000',
            '1|' + now + '|duplicate',
            '1|' + now + '|duplicate',
            '',
            '  ',
        ].join('\r\n');
        const legacy = ' قبل | legacy single block\nنص\n';
        const original = { memoryContext: legacy, unrelated: { flags: [false, null, 1] } };
        await db.set(scope, encrypt(JSON.stringify(original), user));
        await db.set(scope + '-memoryUser', encrypt(raw, user));
        await db.set(scope + '-memoryVersion', encrypt('3.1.0', user));
        const before = await redis.mget(...store.keys(scope));
        for (let i = 0; i < 3; i++) {
            const state = await store.snapshot(scope, user);
            t.is(state.archive.memoryUser, raw);
            t.is(state.archive.memoryLegacy, legacy);
            t.deepEqual(state.saved, original);
            await store.preload(scope, user);
        }
        t.deepEqual(await redis.mget(...store.keys(scope)), before);
        await add(scope, 'one new note');
        t.is(decrypt(await db.get(scope + '-memoryUser'), user), raw + '\n3|' + now + '|one new note');
        t.deepEqual(JSON.parse(decrypt(await db.get(scope), user)), original);
    }
);

local(
    'encrypts plaintext legacy with round-trip verification, preserves expiry and decrypts historical CBC',
    async (t) => {
        const id = 'encrypt';
        const keys = store.keys(id);
        const bare = 'plain | experimental\n  سري \n';
        const original = JSON.stringify({ value: bare, expires: null, marker: 'keep' }, null, 2);
        await redis.set(keys[3], original, 'PX', 60000);
        const ttl = await redis.pttl(keys[3]);
        const recovered = await store.snapshot(id, user);
        t.is(recovered.archive.memoryUser, bare);
        const sealed = await redis.get(keys[3]);
        t.false(sealed.includes(bare));
        t.is(decrypt(sealed, service), original);
        t.true((await redis.pttl(keys[3])) <= ttl && (await redis.pttl(keys[3])) > 0);
        const iv = randomBytes(16);
        const cipher = createCipheriv('aes-256-cbc', Buffer.from(user, 'hex'), iv);
        await db.set(
            id + '-memorySelf',
            iv.toString('hex') + ':' + cipher.update('pre-GCM', 'utf8', 'hex') + cipher.final('hex')
        );
        t.is((await store.snapshot(id, user)).archive.memorySelf, 'pre-GCM');
    }
);

local(
    'original JSON with unpaired UTF-16 surrogates and unrelated root fields survives protection, append, and old-reader decoding',
    async (t) => {
        const id = 'json-strings';
        const keys = store.keys(id);
        const original = '台北\ud800\ud83e\udda4\udfff';
        await redis.set(keys[3], JSON.stringify({ value: original, expires: null }));
        await redis.set(keys.at(-1), JSON.stringify({ value: { userContext: original }, expires: null }));
        t.is((await store.snapshot(id, user)).archive.memoryUser, original);
        t.false((await redis.get(keys.at(-1))).includes('userContext'));
        await add(id, 'new');
        const expected = original + '\n3|' + now + '|new';
        t.is((await store.snapshot(id, user)).archive.memoryUser, expected);
        t.is(JSON.parse(decrypt(await db.get(id + '-memoryUser'), user)), expected);
        t.deepEqual((await store.snapshot(id, user)).saved, { userContext: original });
    }
);

local(
    'missing keys, wrong keys, malformed envelopes and authentication failures leave canonical bytes intact',
    async (t) => {
        const id = 'failclosed';
        await add(id, 'private sentinel');
        const keys = store.keys(id);
        const before = await redis.mget(...keys);
        await store.preload(id, user);
        await t.throwsAsync(store.preload(id, other));
        await t.throwsAsync(store.preload(id, ''));
        await t.throwsAsync(new AssistantMemoryStorage(db, other).snapshot(id, user));
        t.deepEqual(await redis.mget(...keys), before);
        const raw = before[3];
        await redis.set(keys[3], raw.slice(0, -2) + (raw.endsWith('00') ? '01' : '00'));
        const corrupt = await redis.mget(...keys);
        // A warm prompt can use only its previously authenticated copy when the
        // backing payload is damaged under an unchanged GCM tag. Cold/archive
        // reads and every mutation authenticate the full ciphertext.
        t.true((await store.preload(id, user, 'sentinel')).sections.join(' ').includes('private sentinel'));
        await redis.del(store.viewKey(keys));
        await t.throwsAsync(new AssistantMemoryStorage(db, service).preload(id, user));
        await t.throwsAsync(store.snapshot(id, user));
        await t.throwsAsync(add(id, 'must not overwrite'));
        t.deepEqual(await redis.mget(...keys), corrupt);
        const keyless = new AssistantMemoryStorage(db, null);
        await t.throwsAsync(keyless.update('no-key', null, (a) => ({ ...a, memoryUser: 'secret' })));
        t.is(await redis.exists(...keyless.keys('no-key')), 0);
        await redis.set(keys[3], 'private sentinel broken JSON');
        const e = await t.throwsAsync(store.snapshot(id, user));
        t.false(e.message.includes('sentinel'));
        const malformed = wireEnvelope({ value: encrypt('sentinel private content', user), assistantMemoryEncoding: 'json-string-v1' });
        await redis.set(keys[3], malformed);
        await t.throwsAsync(add(id, 'must not overwrite'), { message: 'Invalid memory string encoding.' });
        t.is(await redis.get(keys[3]), malformed);
    }
);

local(
    'invalid UTF-8 in clear or encrypted historical data survives reads and attempted edits byte for byte',
    async (t) => {
        const id = 'invalid-utf8';
        const field = store.keys(id)[3];
        const invalid = Buffer.from([0x61, 0xff, 0x62]);
        const iv = randomBytes(16);
        const cipher = createCipheriv('aes-256-cbc', Buffer.from(user, 'hex'), iv);
        const encrypted =
            iv.toString('hex') +
            ':' +
            Buffer.concat([cipher.update(invalid), cipher.final()]).toString('hex');
        for (const bytes of [
            Buffer.concat([Buffer.from('{"value":"'), invalid, Buffer.from('"}')]),
            Buffer.from(wireEnvelope({ value: encrypted })),
        ]) {
            await redis.set(field, bytes);
            await t.throwsAsync(store.preload(id, user));
            await t.throwsAsync(store.snapshot(id, user));
            await t.throwsAsync(add(id, 'unrelated edit'));
            t.deepEqual(await redis.getBuffer(field), bytes);
        }
    }
);

local(
    '64 competing appends across independent clients survive, retries deduplicate, warm views detect old writers',
    async (t) => {
        const id = 'parallel';
        const secondRedis = redis.duplicate();
        const second = new AssistantMemoryStorage(
            new Keyv({ store: new KeyvRedis(secondRedis), namespace: db.opts.namespace }),
            service
        );
        try {
            await Promise.all(
                Array.from({ length: 64 }, (_, i) => add(id, 'event ' + i, i % 2 ? store : second))
            );
            await Promise.all(Array.from({ length: 8 }, () => add(id, 'event 63')));
            const { archive, revision } = await store.snapshot(id, user);
            t.is(new Set(memoryRows(archive).map((row) => row.content)).size, 64);
            t.is(memoryRows(archive).length, 64);
            await store.preload(id, user);
            await db.set(id + '-memoryDirectives', encrypt('1|' + now + '|fresh directive', user));
            t.true((await store.preload(id, user)).sections.includes('fresh directive'));
            await t.throwsAsync(store.update(id, user, (a) => ({ ...a, memoryUser: '' }), revision));
            t.is(memoryRows((await second.snapshot(id, user)).archive).length, 65);
            t.deepEqual(
                (await store.read(store.keys(id), (await second.snapshot(id, user)).revision)).length,
                1
            );
        } finally {
            secondRedis.disconnect();
        }
    }
);

local(
    'exact forget, corrections, stale retries, clear and existing Keyv readers agree after a new process opens the store',
    async (t) => {
        const id = 'forget';
        await add(id, 'orange climate memo');
        await add(id, 'orange memo in another project');
        const initial = await store.snapshot(id, user);
        const [note] = searchNotes(initial.archive, 'climate');
        await store.update(
            id,
            user,
            (a) => editNotes(a, [{ action: 'replace', id: note.id, content: 'purple climate memo' }], now),
            initial.revision
        );
        const fresh = new AssistantMemoryStorage(db, service);
        const next = await fresh.snapshot(id, user);
        const [updated] = searchNotes(next.archive, 'purple');
        await fresh.update(
            id,
            user,
            (a) => editNotes(a, [{ action: 'forget', id: updated.id }], now),
            next.revision
        );
        await t.throwsAsync(
            store.update(
                id,
                user,
                (a) => editNotes(a, [{ content: 'orange climate memo' }], now),
                initial.revision
            )
        );
        const final = decrypt(await db.get(id + '-memoryUser'), user);
        t.true(final.endsWith('|orange memo in another project'));
        t.false(final.includes('climate'));
        t.deepEqual(searchNotes((await store.snapshot(id, user)).archive, 'climate'), []);
        t.deepEqual(searchNotes((await store.snapshot('separate-assistant', user)).archive, 'orange'), []);
    }
);

local(
    'authenticated shared views recover after tampering and cannot cross credentials or scopes',
    async (t) => {
        const id = 'view-integrity';
        await add(id, 'sentinel fact');
        const fresh = new AssistantMemoryStorage(db, service);
        const keys = store.keys(id);
        const derived = store.viewKey(keys);
        const signed = await redis.get(derived);
        t.false(signed.includes('sentinel'));
        t.truthy((await fresh.snapshot(id, user, true)).prepared);
        await redis.set(derived, signed.slice(0, -2) + (signed.endsWith('00') ? '01' : '00'));
        t.true((await fresh.preload(id, user, 'sentinel')).sections.join(' ').includes('sentinel'));
        await t.throwsAsync(fresh.preload(id, other, 'sentinel'));
        const otherId = id + '-other';
        await redis.set(store.viewKey(store.keys(otherId)), signed);
        t.false((await fresh.preload(otherId, user, 'sentinel')).sections.join(' ').includes('sentinel'));
    }
);

local('restoring an RDB preserves encrypted originals, deletion epochs and write receipts without the view', async (t) => {
    const id = 'snapshot-recovery';
    const retained = '1|1999-06-04|  بوصلة | desk-17\r\nold line  \nold line  ';
    await store.update(id, user, (a) => ({ ...a, memoryDirectives: retained }));
    const before = await store.snapshot(id, user);
    const receipt = { operationId: 'archived-request', epoch: before.epoch };
    const append = (a) => editNotes(a, [{ content: 'withdrawn fact' }], now);
    await store.update(id, user, append, undefined, receipt);
    const added = await store.snapshot(id, user);
    await store.update(id, user, (a) => ({ ...a, memoryUser: '' }), added.revision);
    const correct = await store.snapshot(id, user);
    const keys = store.keys(id);
    const encrypted = await redis.mgetBuffer(...keys);
    await redis.del(store.viewKey(keys));
    await redis.save();
    await stopPrivateRedis();
    await startPrivateRedis();
    t.deepEqual(await redis.mgetBuffer(...keys), encrypted);
    t.deepEqual((await store.snapshot(id, user)).archive, correct.archive);
    await t.throwsAsync(store.snapshot(id, other));
    t.true((await store.preload(id, user)).sections[1].includes('desk-17'));
    await store.update(id, user, append, undefined, receipt);
    await t.throwsAsync(store.update(id, user, append, undefined, { ...receipt, operationId: 'late' }));
    t.is((await store.snapshot(id, user)).archive.memoryUser, '');
    t.is(decrypt(await db.get(id + '-memoryDirectives'), user), retained);
});

local('receipts and deletion epochs survive client changes and retries', async (t) => {
    const id = 'receipts';
    const second = new AssistantMemoryStorage(db, service);
    const initial = await store.preload(id, user);
    const append = (a) => editNotes(a, [{ content: 'sensitive saved fact' }], now);
    const receipt = { operationId: 'synthetic-op', epoch: initial.epoch };
    await Promise.all([
        store.update(id, user, append, undefined, receipt),
        second.update(id, user, append, undefined, receipt),
    ]);
    const state = await store.snapshot(id, user);
    t.is(memoryRows(state.archive).length, 1);
    await second.update(id, user, (a) => ({ ...a, memoryUser: '' }), state.revision);
    await store.update(id, user, append, undefined, receipt);
    await t.throwsAsync(
        store.update(id, user, append, undefined, { ...receipt, operationId: 'late-operation' })
    );
    t.deepEqual(memoryRows((await second.snapshot(id, user)).archive), []);
});

local(
    'offline sweep protects dormant envelopes byte for byte without user keys, keeps TTL, stops on damage, and is idempotent',
    async (t) => {
        const ns = 'dormant[1]';
        const key = ns + ':legacy';
        const opaque = encrypt('old user notes', user);
        const original = JSON.stringify({ value: opaque, legacyField: 'untouched', expires: null }, null, 2);
        await redis.set(key, original, 'PX', 60000);
        await redis.set('dormant1:untouched', original);
        const audit = await protectNamespace(redis, ns, service);
        t.is(audit.unwrapped, 1);
        t.is(audit.protected, 0);
        t.is(await redis.get(key), original);
        const converted = await protectNamespace(redis, ns, service, true);
        t.is(converted.protected, 1);
        const encrypted = await redis.get(key);
        t.is(decrypt(encrypted, service), original);
        t.is(decrypt(JSON.parse(decrypt(encrypted, service)).value, user), 'old user notes');
        t.true((await redis.pttl(key)) > 0);
        t.is(await redis.get('dormant1:untouched'), original);
        t.is((await protectNamespace(redis, ns, service, true)).protected, 0);
        await redis.set(ns + ':still-plain', original);
        const wrongKey = await protectNamespace(redis, ns, other, true);
        t.is(wrongKey.invalid, 1);
        t.is(wrongKey.protected, 0);
        t.is(await redis.get(ns + ':still-plain'), original);
        await redis.set(ns + ':damaged', 'broken data');
        t.is((await protectNamespace(redis, ns, service, true)).invalid, 1);
        t.is(await redis.get(ns + ':damaged'), 'broken data');
    }
);

local(
    'paired legacy storage preload and new warm/cold preload on encrypted synthetic archives',
    async (t) => {
        for (const size of [0, 100, 1000, 5000]) {
            const scope = 'bench-' + size;
            for (const section of ['memorySelf', 'memoryDirectives', 'memoryTopics', 'memoryUser']) {
                const lines = Array.from({ length: size }, (_, i) =>
                    [i % 8 === 0 ? 1 : 3, now, 'synthetic fixture ' + i + ' unique-' + section].join('|')
                ).join('\n');
                await db.set(scope + '-' + section, encrypt(lines, user));
            }
            const prior = async () =>
                Promise.all(
                    ['memorySelf', 'memoryDirectives', 'memoryTopics', 'memoryUser', 'memoryContext', ''].map(
                        async (section) => {
                            const raw = await db.get(scope + (section ? '-' + section : ''));
                            const content = raw ? decrypt(raw, user) : '';
                            return processMemoryContent(
                                content,
                                section === 'memoryTopics'
                                    ? { numResults: 10 }
                                    : { priority: 1, stripMetadata: true }
                            );
                        }
                    )
                );
            const measure = async (fn) => {
                const start = performance.now();
                await fn();
                return performance.now() - start;
            };
            const before = [],
                after = [],
                first = [];
            await store.preload(scope, user);
            for (let i = 0; i < 35; i++) {
                if (i % 2) after.push(await measure(() => store.preload(scope, user)));
                before.push(await measure(prior));
                if (!(i % 2)) after.push(await measure(() => store.preload(scope, user)));
                if (i < 10) {
                    await redis.del(store.viewKey(store.keys(scope)));
                    first.push(
                        await measure(() => new AssistantMemoryStorage(db, service).preload(scope, user))
                    );
                    await redis.ping(); // drain the asynchronous cache fill before the next pair
                }
            }
            const stats = (x) => {
                x.sort((a, b) => a - b);
                return [0.5, 0.95].map((p) => Number(x[Math.ceil(p * x.length) - 1].toFixed(3)));
            };
            t.log(
                JSON.stringify({
                    rows: 4 * size,
                    legacyMs: stats(before),
                    sharedViewMs: stats(after),
                    firstAccessMs: stats(first),
                    pairs: 35,
                    firstAccessSamples: 10,
                })
            );
            const state = await store.snapshot(scope, user);
            t.deepEqual((await store.preload(scope, user)).sections, promptSections(state.archive));
        }
    }
);
