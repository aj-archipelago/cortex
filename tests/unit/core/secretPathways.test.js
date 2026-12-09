import test from 'ava';
import { getEntityStore } from '../../../lib/MongoEntityStore.js';
import { withAssistantExecutionUser } from '../../../lib/assistantExecution.js';
import { config } from '../../../config.js';
import update from '../../../pathways/system/entity/sys_entity_update.js';
import storeSecret from '../../../pathways/system/entity/tools/sys_tool_store_secret.js';
import { decryptSecret } from '../../../lib/secretCrypto.js';

function fixture(t, { owner = 'alice', persist = true } = {}) {
    const store = getEntityStore();
    const old = { get: store.getEntity, upsert: store.upsertEntity, key: config.get('redisEncryptionKey') };
    let entity = { id: 'personal', assocUserIds: [owner], personalOwnerId: owner, name: 'Assistant' };
    let writes = 0;
    store.getEntity = async () => structuredClone(entity);
    store.upsertEntity = async next => { writes++; if (!persist) return null; entity = structuredClone(next); return next.id; };
    t.teardown(() => { store.getEntity = old.get; store.upsertEntity = old.upsert; config.set('redisEncryptionKey', old.key); });
    return { entity: () => entity, writes: () => writes };
}
test.serial('entity update denies a forged owner even with a matching target association', async t => {
    const state = fixture(t, { owner: 'victim' });
    const result = JSON.parse(await withAssistantExecutionUser('attacker', () => update.executePathway({ args: { entityId: 'personal', contextId: 'victim', secrets: '{"API_KEY":"synthetic"}' } })));
    t.truthy(result.error); t.is(state.writes(), 0);
});
for (const key of [null, '', 'invalid']) test.serial(`StoreSecret does not write or report success with unavailable encryption (${String(key)})`, async t => {
    const state = fixture(t); config.set('redisEncryptionKey', key);
    const result = JSON.parse(await withAssistantExecutionUser('alice', () => storeSecret.executePathway({ args: { entityId: 'personal', name: 'API_KEY', value: 'synthetic' } })));
    t.false(result.success); t.is(state.writes(), 0);
});
test.serial('StoreSecret persists ciphertext and fails on persistence failure', async t => {
    const state = fixture(t); config.set('redisEncryptionKey', 'a'.repeat(64));
    const result = JSON.parse(await withAssistantExecutionUser('alice', () => storeSecret.executePathway({ args: { entityId: 'personal', name: 'API_KEY', value: 'synthetic' } })));
    t.true(result.success); t.is(state.writes(), 1); t.is(decryptSecret(state.entity().secrets.API_KEY, 'a'.repeat(64)), 'synthetic'); t.false(JSON.stringify(result).includes('synthetic'));
});
test.serial('StoreSecret never reports a failed write as successful', async t => {
    const state = fixture(t, { persist: false }); config.set('redisEncryptionKey', 'a'.repeat(64));
    const result = JSON.parse(await storeSecret.executePathway({ args: { entityId: 'personal', name: 'API_KEY', value: 'synthetic' } }));
    t.false(result.success); t.is(state.writes(), 1); t.falsy(state.entity().secrets);
});
