import test from 'ava';

process.env.WHISPER_MEDIA_API_URL = 'http://media-helper.test';

const { axios } = await import('../../../lib/requestExecutor.js');
const { default: tool } = await import('../../../pathways/system/entity/tools/sys_tool_view_image.js');

const plan = [
    { kind: 'chat', userContextId: 'user-1', chatId: 'chat-1', write: true },
];

test.beforeEach((t) => {
    t.context.originalGet = axios.get;
});

test.afterEach.always((t) => {
    axios.get = t.context.originalGet;
});

test.serial('ViewImages rejects local paths outside the cloud mount with an actionable error', async t => {
    const resolver = {};
    const result = JSON.parse(await tool.executePathway({ resolver, args: {
        files: ['/workspace/review_jb/sheet1.jpg', 'file:///workspace/review_jb/sheet2.jpg'],
        fileAccessPlan: [{ kind: 'chat', userContextId: 'user', chatId: 'current', write: true }],
    } }));
    t.regex(result.error, /Local workspace image is not in the file collection/);
    t.regex(result.error, /Copy this exact file/);
    t.is(result.imageUrls, undefined);
    t.is(resolver.tool, undefined);
});

test.serial('ViewImages skips legacy metadata enrichment, uses a 10s timeout, preserves GCS backup and order', async t => {
    const seenRequests = [];
    axios.get = async (url, config) => {
        const parsed = new URL(url);
        const blobPath = parsed.searchParams.get('blobPath');
        seenRequests.push({
            blobPath,
            includeMetadata: parsed.searchParams.get('includeMetadata'),
            ensureBackup: parsed.searchParams.get('ensureBackup'),
            timeout: config?.timeout,
        });
        const exp = new Date(Date.now() + 180_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
        const sasUrl = `https://storage.blob.core.windows.net/cortexfiles-user-1/${blobPath}?se=${encodeURIComponent(exp)}&sig=test`;
        return {
            status: 200,
            data: {
                blobPath,
                url: sasUrl,
                shortLivedUrl: sasUrl,
                gcs: `gs://bucket/user-1/${blobPath}`,
                contentType: 'image/png',
            },
        };
    };

    const files = [
        '/workspace/files/chats/chat-1/00-cover.png',
        '/workspace/files/chats/chat-1/01-dish.png',
        '/workspace/files/chats/chat-1/02-orbit.png',
    ];
    const resolver = {};
    const result = JSON.parse(await tool.executePathway({
        resolver,
        args: { files, fileAccessPlan: plan },
    }));

    t.true(result.success);
    t.is(result.imageUrls.length, 3);
    t.deepEqual(
        result.imageUrls.map((item) => item.blobPath),
        [
            'chats/chat-1/00-cover.png',
            'chats/chat-1/01-dish.png',
            'chats/chat-1/02-orbit.png',
        ],
    );
    t.is(result.imageUrls[0].gcs, 'gs://bucket/user-1/chats/chat-1/00-cover.png');
    t.is(seenRequests.length, 3);
    for (const req of seenRequests) {
        t.is(req.includeMetadata, 'false');
        t.is(req.ensureBackup, 'true');
        t.is(req.timeout, 10000);
    }
});

test.serial('ViewImages retries once on transient lookup timeout and succeeds', async t => {
    let attempts = 0;
    axios.get = async (url) => {
        attempts += 1;
        if (attempts === 1) {
            throw Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ECONNABORTED' });
        }
        const blobPath = new URL(url).searchParams.get('blobPath');
        const exp = new Date(Date.now() + 180_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
        const sasUrl = `https://storage.blob.core.windows.net/cortexfiles-user-1/${blobPath}?se=${encodeURIComponent(exp)}&sig=test`;
        return {
            status: 200,
            data: { blobPath, url: sasUrl, shortLivedUrl: sasUrl, contentType: 'image/jpeg' },
        };
    };

    const result = JSON.parse(await tool.executePathway({
        resolver: {},
        args: {
            files: ['/workspace/files/chats/chat-1/03-lasers.jpg'],
            fileAccessPlan: plan,
        },
    }));

    t.is(attempts, 2);
    t.true(result.success);
    t.is(result.imageUrls.length, 1);
    t.is(result.imageUrls[0].blobPath, 'chats/chat-1/03-lasers.jpg');
});

test.serial('ViewImages distinguishes persistent transient timeouts from true 404s', async t => {
    axios.get = async (url) => {
        const blobPath = new URL(url).searchParams.get('blobPath');
        if (blobPath.endsWith('03-lasers.jpg')) {
            throw Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ECONNABORTED' });
        }
        return { status: 404 };
    };

    const result = JSON.parse(await tool.executePathway({
        resolver: {},
        args: {
            files: [
                '/workspace/files/chats/chat-1/03-lasers.jpg',
                '/workspace/files/chats/chat-1/missing.jpg',
            ],
            fileAccessPlan: plan,
        },
    }));

    t.truthy(result.error);
    t.regex(result.error, /Temporary storage lookup error for .*03-lasers\.jpg/);
    t.regex(result.error, /File not found at the supplied reference: .*missing\.jpg/);
});

test.serial('ViewImages returns structured JSON errors for empty files or missing fileAccessPlan', async t => {
    const resolver = {};
    const missingFiles = JSON.parse(await tool.executePathway({
        resolver,
        args: { files: [], fileAccessPlan: plan },
    }));
    t.regex(missingFiles.error, /Files parameter is required/);
    t.is(resolver.tool, undefined);

    const missingScope = JSON.parse(await tool.executePathway({
        resolver,
        args: { files: ['/workspace/files/chats/chat-1/01.png'], fileAccessPlan: [] },
    }));
    t.regex(missingScope.error, /No file access scope/);
    t.is(resolver.tool, undefined);
});
