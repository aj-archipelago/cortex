import test from 'ava';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WeeklyCostDebitStore, DEBITS_COLLECTION } from '../../../lib/WeeklyCostDebitStore.js';
import { budgetDatabase } from '../../helpers/budgetDatabase.js';

test('persistent journal survives Mongo downtime and a fresh process restores it once', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'budget-journal-'));
    t.teardown(() => rm(directory, { recursive: true, force: true }));
    const { db, tables } = budgetDatabase();
    const event = { _id: createHash('sha256').update('journal-test').digest('hex'), apiKeyId: 'test',
        periodId: 'test:period', spentMicros: 1_000_000, createdAt: new Date(), admittedAt: new Date() };
    const offline = new WeeklyCostDebitStore({ database: async () => { throw new Error('Mongo offline'); }, directory: () => directory });
    await t.throwsAsync(() => offline.save(event));
    t.deepEqual(await readdir(directory), [`${event._id}.json`]);
    const restored = new WeeklyCostDebitStore({ database: async () => db, directory: () => directory });
    await restored.restore();
    t.deepEqual(await readdir(directory), []);
    t.is((await restored.get(event._id)).spentMicros, 1_000_000);
    await restored.complete([event._id]);
    await restored.save({ ...event, spentMicros: 99_000_000 });
    t.is(tables.get(DEBITS_COLLECTION).size, 1);
    t.is((await restored.get(event._id)).state, 'complete');
    t.is((await restored.get(event._id)).spentMicros, 1_000_000);
});

test('lost Mongo insert acknowledgement retains a replayable journal without duplicate work', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'budget-journal-'));
    t.teardown(() => rm(directory, { recursive: true, force: true }));
    const { db, tables } = budgetDatabase();
    let fail = true;
    const database = async () => ({ collection(name) {
        const collection = db.collection(name), update = collection.updateOne;
        collection.updateOne = async (...args) => {
            const result = await update(...args);
            if (fail) { fail = false; throw new Error('insert reply lost'); }
            return result;
        };
        return collection;
    } });
    const event = { _id: createHash('sha256').update('ambiguous-insert').digest('hex'), apiKeyId: 'test',
        periodId: 'test:period', spentMicros: 1, createdAt: new Date(), admittedAt: new Date() };
    const store = new WeeklyCostDebitStore({ database, directory: () => directory });
    await t.throwsAsync(() => store.save(event));
    await new WeeklyCostDebitStore({ database, directory: () => directory }).restore();
    t.is(tables.get(DEBITS_COLLECTION).size, 1);
    t.deepEqual(await readdir(directory), []);
});
