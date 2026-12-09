import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export const DEBITS_COLLECTION = 'api_key_cost_debits';
const RETENTION_MS = 90 * 86_400_000;

// Mongo is the durable work queue. App Service's persistent /home journal also
// retains completions while Mongo is unavailable, including across restarts.
// Documents contain cost/period metadata, never credentials or model content.
export class WeeklyCostDebitStore {
    constructor({ database, directory = () => null, now = () => new Date() }) {
        Object.assign(this, { database, directory, now });
        this.pending = new Map();
        this.saving = new Map();
    }

    async collection() {
        const collection = (await this.database()).collection(DEBITS_COLLECTION);
        if (!this.indexes) {
            this.indexes = Promise.all([
                collection.createIndex({ state: 1, createdAt: 1 }),
                collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
            ]).catch(error => { this.indexes = null; throw error; });
        }
        await this.indexes;
        return collection;
    }

    async journal(event) {
        const directory = this.directory();
        if (!directory) return;
        await mkdir(directory, { recursive: true });
        const temporary = join(directory, `${event._id}.${randomUUID()}.tmp`);
        const file = await open(temporary, 'wx', 0o600);
        try {
            await file.writeFile(JSON.stringify(event));
            await file.sync();
        } finally { await file.close(); }
        await rename(temporary, join(directory, `${event._id}.json`));
    }

    async removeJournal(id) {
        const directory = this.directory();
        if (directory) await unlink(join(directory, `${id}.json`)).catch(error => {
            if (error.code !== 'ENOENT') throw error;
        });
    }

    async save(event, { journal = true } = {}) {
        if (this.saving.has(event._id)) return this.saving.get(event._id);
        this.pending.set(event._id, event);
        const work = (async () => {
            if (journal) await this.journal(event);
            const collection = await this.collection();
            try {
                await collection.updateOne({ _id: event._id }, { $setOnInsert: {
                    ...event, state: 'pending', createdAt: new Date(event.createdAt),
                    retryAt: this.now(),
                } }, { upsert: true });
            } catch (error) {
                // Concurrent workers can restore the same journal file.
                if (error.code !== 11000) throw error;
            }
            this.pending.delete(event._id);
            await this.removeJournal(event._id);
        })().finally(() => this.saving.delete(event._id));
        this.saving.set(event._id, work);
        return work;
    }

    async restore(limit = 100) {
        const directory = this.directory();
        if (directory) {
            const files = await readdir(directory).catch(error => {
                if (error.code === 'ENOENT') return [];
                throw error;
            });
            for (const name of files.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).slice(0, limit)) {
                try {
                    const event = JSON.parse(await readFile(join(directory, name), 'utf8'));
                    if (event._id + '.json' !== name) throw new Error('Invalid budget journal identity');
                    this.pending.set(event._id, event);
                } catch (error) { if (error.code !== 'ENOENT') throw error; }
            }
        }
        for (const event of [...this.pending.values()].slice(0, limit)) await this.save(event);
    }

    async get(id) { return (await this.collection()).findOne({ _id: id }); }

    async pendingEvents(limit = 100) {
        return (await this.collection()).find({ state: 'pending', retryAt: { $lte: this.now() } }).sort({ createdAt: 1 }).limit(limit).toArray();
    }

    async defer(id) {
        await (await this.collection()).updateOne({ _id: id, state: 'pending' }, {
            $set: { retryAt: new Date(+this.now() + 30_000) },
        });
    }

    async assignPeriod(id, budget) {
        await (await this.collection()).updateOne({ _id: id, periodId: null }, { $set: {
            periodId: budget.periodId, start: budget.start, end: budget.end,
            weeklyUsd: budget.weeklyUsd,
        } });
        return this.get(id);
    }

    async complete(ids) {
        if (!ids.length) return;
        await (await this.collection()).updateMany({ _id: { $in: ids } }, {
            $set: { state: 'complete', completedAt: this.now(), expiresAt: new Date(+this.now() + RETENTION_MS) },
        });
    }
}
