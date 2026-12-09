const clone = value => value == null ? value : structuredClone(value);
const get = (row, key) => key.split('.').reduce((value, part) => value?.[part], row);
const matches = (row, filter) => row && Object.entries(filter).every(([key, value]) => {
    if (key === '$or') return value.some(item => matches(row, item));
    const actual = get(row, key);
    if (value && typeof value === 'object' && !(value instanceof Date)) {
        if ('$in' in value) return value.$in.includes(actual);
        if ('$exists' in value) return (actual !== undefined) === value.$exists;
        if ('$lte' in value) return actual <= value.$lte;
    }
    return value === null ? actual == null : actual === value;
});

// Minimal Mongo semantics for deterministic failure/race tests. The Redis
// integration suite separately exercises the actual Lua programs.
export function budgetDatabase({ beforeRead = async () => {}, beforeWrite = async () => {}, bulkFailure = () => null } = {}) {
    const tables = new Map();
    const db = { collection(name) {
        if (!tables.has(name)) tables.set(name, new Map());
        const docs = tables.get(name);
        const apply = (filter, update, options = {}) => {
            const previous = docs.get(filter._id);
            if (previous && !matches(previous, filter)) {
                if (options.upsert) throw Object.assign(new Error('Duplicate _id'), { code: 11000 });
                return { matchedCount: 0 };
            }
            if (!previous && !options.upsert) return { matchedCount: 0 };
            const row = previous || { _id: filter._id, ...clone(update.$setOnInsert) };
            Object.assign(row, clone(update.$set));
            for (const [field, value] of Object.entries(update.$max || {})) row[field] = Math.max(row[field] || 0, value);
            docs.set(row._id, row);
            return { matchedCount: previous ? 1 : 0, upsertedCount: previous ? 0 : 1 };
        };
        return {
            async createIndex() { await beforeWrite(name); return 'index'; },
            async findOne(filter) { await beforeRead(name); return clone([...docs.values()].find(row => matches(row, filter)) || null); },
            async updateOne(filter, update, options) { await beforeWrite(name); return apply(filter, update, options); },
            async updateMany(filter, update) {
                await beforeWrite(name);
                for (const row of docs.values()) if (matches(row, filter)) apply({ _id: row._id }, update);
            },
            find(filter) {
                let size = Infinity;
                const cursor = {
                    sort() { return cursor; },
                    limit(value) { size = value; return cursor; },
                    async toArray() { await beforeRead(name); return clone([...docs.values()].filter(row => matches(row, filter)).sort((a, b) => +a.createdAt - +b.createdAt).slice(0, size)); },
                };
                return cursor;
            },
            async bulkWrite(ops) {
                await beforeWrite(name);
                const error = bulkFailure(name, ops);
                const failed = error ? new Set(error.writeErrors?.map(item => item.index) || ops.map((_, index) => index)) : new Set();
                ops.forEach(({ updateOne: op }, index) => { if (!failed.has(index)) apply(op.filter, op.update, op); });
                if (error) throw error;
            },
        };
    } };
    return { db, tables };
}
