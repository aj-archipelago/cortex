import test from 'ava';

process.env.WHISPER_MEDIA_API_URL = 'http://media-helper.test';
const { axios } = await import('../../../lib/requestExecutor.js');
const { deleteFilesInFileAccessPlan, createContextFileRef } = await import('../../../lib/fileUtils.js');
const { default: pathway } = await import('../../../pathways/system/entity/tools/sys_tool_file_collection.js');
const plan = [{ kind: 'chat', userContextId: 'user', chatId: 'chat', write: true }];

test.beforeEach(t => { t.context.get = axios.get; t.context.delete = axios.delete; });
test.afterEach.always(t => { axios.get = t.context.get; axios.delete = t.context.delete; });

const metadata = blobPath => ({ status: 200, data: {
    blobPath, url: `https://storage.test/${blobPath}`, displayFilename: blobPath.split('/').at(-1),
} });
const remove = async fileIds => JSON.parse(await pathway.executePathway({
    args: { operation: 'remove', fileIds, fileAccessPlan: plan }, resolver: {},
}));

test.serial('batch removal bounds lookup concurrency and deletes each unique scoped file once', async t => {
    let active = 0;
    let maxActive = 0;
    axios.get = async url => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise(resolve => setImmediate(resolve));
        active--;
        const params = new URL(url).searchParams;
        t.is(params.get('ensureBackup'), 'false');
        return metadata(params.get('blobPath'));
    };
    const files = Array.from({ length: 51 }, (_, i) => `chats/chat/photo-${i}.heic`);
    const deleted = [];
    axios.delete = async (url, options) => {
        t.is(new URL(url).searchParams.get('chatId'), 'chat');
        t.true(options.timeout < pathway.timeout * 1000);
        t.true(options.signal instanceof AbortSignal);
        deleted.push(...options.data.blobPaths);
        return { status: 200, data: { results: options.data.blobPaths.map(blobPath => ({ blobPath, deleted: true })) } };
    };
    const result = await remove([...files, files[0]]);
    t.is(maxActive, 4);
    t.deepEqual(deleted, files);
    t.true(result.success);
    t.false(result.partial);
    t.is(result.removedCount, 51);
});

test.serial('mixed removal reports partial completion and exact unconfirmed references', async t => {
    axios.get = async url => metadata(new URL(url).searchParams.get('blobPath'));
    axios.delete = async () => ({ status: 200, data: { results: [
        { blobPath: 'chats/chat/removed.txt', deleted: true },
        { blobPath: 'chats/chat/unconfirmed.txt', deleted: false },
    ] } });
    const result = await remove(['chats/chat/removed.txt', 'chats/chat/unconfirmed.txt']);
    t.false(result.success);
    t.true(result.partial);
    t.is(result.removedCount, 1);
    t.deepEqual(result.retryFileRefs, [createContextFileRef('user', 'chats/chat/unconfirmed.txt')]);
    t.regex(result.message, /not confirmed/);
});

test.serial('missing targets cannot be reported as a fully successful batch', async t => {
    axios.get = async url => {
        const blobPath = new URL(url).searchParams.get('blobPath');
        return blobPath.endsWith('missing.txt') ? { status: 404 } : metadata(blobPath);
    };
    axios.delete = async (url, options) => ({ status: 200, data: {
        results: options.data.blobPaths.map(blobPath => ({ blobPath, deleted: true })),
    } });
    const result = await remove(['chats/chat/removed.txt', 'chats/chat/missing.txt']);
    t.false(result.success);
    t.true(result.partial);
    t.deepEqual(result.notFoundFiles, ['chats/chat/missing.txt']);
});

test.serial('expired deletion budget never starts a mutation', async t => {
    axios.delete = () => t.fail('Expired request must not delete files');
    const result = await deleteFilesInFileAccessPlan([
        { _contextId: 'user', blobPath: 'chats/chat/file.txt' },
    ], plan, { deadline: Date.now() - 1 });
    t.deepEqual(result, [false]);
});

test.serial('budget exhaustion preserves confirmed results and does not start another batch', async t => {
    const now = Date.now;
    let clock = now();
    Date.now = () => clock;
    t.teardown(() => { Date.now = now; });
    const deadline = clock + 10000;
    const files = [
        { _contextId: 'user', blobPath: 'chats/chat/first.txt' },
        { _contextId: 'other-user', blobPath: 'chats/other/second.txt' },
    ];
    let calls = 0;
    axios.delete = async (_, options) => {
        calls++;
        t.is(options.timeout, 10000);
        clock = deadline + 1;
        return { status: 200, data: { results: [{ blobPath: files[0].blobPath, deleted: true }] } };
    };
    const result = await deleteFilesInFileAccessPlan(files, [
        ...plan, { kind: 'chat', userContextId: 'other-user', chatId: 'other', write: true },
    ], { deadline });
    t.deepEqual(result, [true, false]);
    t.is(calls, 1);
});
