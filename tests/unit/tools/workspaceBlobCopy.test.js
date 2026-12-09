import test from 'ava';
import { copyCheckpointBlob, SINGLE_COPY_LIMIT, COPY_BLOCK_BYTES } from '../../../pathways/system/entity/tools/shared/workspace_blob_copy.js';

const source = bytes => ({ contentLength: bytes, etag: 'source-etag', metadata: { encrypted: 'true', tag: 'authentication-tag' } });

function fixture({ failBlock, failCommit } = {}) {
    const stages = [], commits = [], singles = [];
    let active = 0, maxActive = 0;
    const client = {
        async syncUploadFromURL(url, options) { singles.push({ url, options }); return { etag: 'small' }; },
        async stageBlockFromURL(id, url, offset, count, options) {
            active++; maxActive = Math.max(active, maxActive);
            await new Promise(resolve => setImmediate(resolve));
            active--;
            stages.push({ id, url, offset, count, options });
            if (failBlock === offset) throw Object.assign(new Error('source changed'), { statusCode: 412 });
        },
        async commitBlockList(ids, options) {
            if (failCommit) throw Object.assign(new Error('destination changed'), { statusCode: 412 });
            commits.push({ ids, options }); return { etag: 'large' };
        },
    };
    return { client, stages, commits, singles, maxActive: () => maxActive };
}

test('small copy preserves source and destination preconditions and encryption metadata', async t => {
    const f = fixture(), props = source(SINGLE_COPY_LIMIT);
    await copyCheckpointBlob(f.client, 'https://storage.test/source', props, { conditions: { ifMatch: 'old' } });
    t.is(f.singles.length, 1); t.is(f.stages.length, 0);
    t.deepEqual(f.singles[0].options, { conditions: { ifMatch: 'old' }, sourceConditions: { ifMatch: props.etag }, metadata: props.metadata });
});

test('an archive above 5 GB is copied as ordered ranges and committed atomically', async t => {
    const f = fixture(), props = source(6 * 1024 ** 3 + 17);
    const result = await copyCheckpointBlob(f.client, 'https://storage.test/source', props, { conditions: { ifMatch: 'old' } });
    t.is(result.etag, 'large'); t.is(f.singles.length, 0); t.is(f.commits.length, 1);
    const stages = f.stages.sort((a, b) => a.offset - b.offset);
    t.is(stages.reduce((sum, x) => sum + x.count, 0), props.contentLength);
    t.true(stages.every((x, i) => x.offset === i * COPY_BLOCK_BYTES && x.count <= COPY_BLOCK_BYTES));
    t.is(stages.at(-1).count, 17); t.deepEqual(f.commits[0].ids, stages.map(x => x.id));
    t.true(stages.every(x => x.options.sourceConditions.ifMatch === props.etag));
    t.is(new Set(stages.map(x => x.id.length)).size, 1); t.is(new Set(stages.map(x => x.id)).size, stages.length);
    t.is(f.maxActive(), 4);
    t.deepEqual(f.commits[0].options, { conditions: { ifMatch: 'old' }, metadata: props.metadata });
});

test('a source change or partial copy never commits over the existing backup', async t => {
    const f = fixture({ failBlock: COPY_BLOCK_BYTES });
    await t.throwsAsync(() => copyCheckpointBlob(f.client, 'https://storage.test/source', source(6 * 1024 ** 3)), { message: 'source changed' });
    t.is(f.commits.length, 0);
});

test('a concurrent destination update fails the final conditional commit', async t => {
    const f = fixture({ failCommit: true });
    await t.throwsAsync(() => copyCheckpointBlob(f.client, 'https://storage.test/source', source(6 * 1024 ** 3), { conditions: { ifNoneMatch: '*' } }), { message: 'destination changed' });
    t.is(f.commits.length, 0);
});

test('losing the lifecycle lease after staging prevents publication', async t => {
    const f = fixture();
    await t.throwsAsync(() => copyCheckpointBlob(f.client, 'https://storage.test/source', source(6 * 1024 ** 3), {}, () => { throw new Error('lease lost'); }), { message: 'lease lost' });
    t.true(f.stages.length > 0); t.is(f.commits.length, 0);
});
