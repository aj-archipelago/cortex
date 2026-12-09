import test from 'ava';

process.env.WHISPER_MEDIA_API_URL = 'http://media-helper.test';

const { axios } = await import('../../../lib/requestExecutor.js');
const { default: pathway } = await import('../../../pathways/system/entity/tools/sys_tool_file_collection.js');

const chatAndUserPlan = [
    { kind: 'chat', userContextId: 'user-1', chatId: 'chat-1', write: true },
    { kind: 'user-files', userContextId: 'user-1' },
];

test.beforeEach((t) => {
    t.context.originalGet = axios.get;
});

test.afterEach.always((t) => {
    axios.get = t.context.originalGet;
});

test.serial('SEARCH reports storage listing failure instead of claiming 0 matches when a scope times out', async (t) => {
    axios.get = async (url) => {
        const params = new URL(url).searchParams;
        if (params.get('fileScope') === 'chat') {
            if (params.get('operation') === 'listNames') {
                return {
                    data: {
                        items: [['chats/chat-1/starlink.jpg', 100, '2026-11-28T20:00:00Z']],
                        truncated: false,
                        metadataIncluded: true,
                    },
                };
            }
            return {
                data: {
                    files: [{ name: 'chats/chat-1/starlink.jpg', url: 'https://files.test/starlink.jpg' }],
                },
            };
        }
        // user-files scope times out on both listNames and listFolder fallback
        throw Object.assign(new Error('timeout of 30000ms exceeded'), { code: 'ECONNABORTED' });
    };

    const result = JSON.parse(await pathway.executePathway({
        args: {
            operation: 'search',
            query: 'editorial-method',
            fileAccessPlan: chatAndUserPlan,
        },
        resolver: {},
    }));

    t.false(result.success);
    t.true(result.partialFailure);
    t.regex(result.error, /timeout of 30000ms exceeded/i);
    t.regex(result.message, /incomplete/i);
});

test.serial('SEARCH flags partialFailure when chat scope matches but user-files scope times out', async (t) => {
    axios.get = async (url) => {
        const params = new URL(url).searchParams;
        if (params.get('fileScope') === 'chat') {
            return {
                data: {
                    items: [['chats/chat-1/starlink-cover.jpg', 100, '2026-11-28T20:00:00Z']],
                    truncated: false,
                    metadataIncluded: true,
                },
            };
        }
        throw Object.assign(new Error('timeout of 30000ms exceeded'), { code: 'ECONNABORTED' });
    };

    const result = JSON.parse(await pathway.executePathway({
        args: {
            operation: 'search',
            query: 'starlink',
            fileAccessPlan: chatAndUserPlan,
        },
        resolver: {},
    }));

    t.true(result.success);
    t.true(result.partialFailure);
    t.is(result.count, 1);
    t.regex(result.message, /incomplete/i);
});

test.serial('LIST reports storage failure instead of claiming an empty collection on timeout', async (t) => {
    axios.get = async () => {
        throw Object.assign(new Error('timeout of 30000ms exceeded'), { code: 'ECONNABORTED' });
    };

    const result = JSON.parse(await pathway.executePathway({
        args: {
            operation: 'list',
            fileAccessPlan: chatAndUserPlan,
        },
        resolver: {},
    }));

    t.false(result.success);
    t.true(result.partialFailure);
    t.regex(result.error, /timeout of 30000ms exceeded/i);
});

test.serial('READ skips backup/legacy metadata scans and distinguishes lookup timeout from missing file', async (t) => {
    const seen = [];
    axios.get = async (url, config) => {
        const params = new URL(url).searchParams;
        seen.push({
            blobPath: params.get('blobPath'),
            ensureBackup: params.get('ensureBackup'),
            includeMetadata: params.get('includeMetadata'),
            timeout: config?.timeout,
        });
        throw Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ECONNABORTED' });
    };

    const result = JSON.parse(await pathway.executePathway({
        args: {
            operation: 'read',
            fileRef: 'chats/chat-1/notes.md',
            fileAccessPlan: [{ kind: 'chat', userContextId: 'user-1', chatId: 'chat-1', write: true }],
        },
        resolver: {},
    }));

    t.is(seen.length, 1);
    t.is(seen[0].ensureBackup, 'false');
    t.is(seen[0].includeMetadata, 'false');
    t.is(seen[0].timeout, 10000);
    t.false(result.success);
    t.true(result.transientError);
    t.regex(result.message, /Temporary storage lookup error/i);
});
