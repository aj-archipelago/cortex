import test from 'ava';

process.env.WHISPER_MEDIA_API_URL = 'http://media-helper.test';
const { axios } = await import('../../../lib/requestExecutor.js');
const { createContextFileRef } = await import('../../../lib/fileUtils.js');
const { default: pathway } = await import('../../../pathways/system/entity/tools/sys_tool_file_collection.js');

const plan = [{ kind: 'chat', userContextId: 'user', chatId: 'chat', write: true }];
const blobPath = 'chats/chat/timeline.ai';
const inputUrl = `https://store.blob.core.windows.net/cortexfiles-user/${blobPath}`;

async function resolve(fileRef, operation = 'resolve') {
    return JSON.parse(await pathway.executePathway({
        args: { operation, fileRef, fileAccessPlan: plan },
        resolver: {},
    }));
}

test.serial('RESOLVE can wait for a new workspace file without returning an unverified link', async t => {
    const signedUrl = `${inputUrl}?sig=verified%2Bsignature`;
    let calls = 0;
    axios.get = async url => {
        calls++;
        const params = new URL(url).searchParams;
        t.is(params.get('blobPath'), blobPath);
        t.is(params.get('ensureBackup'), 'false');
        if (calls === 1) return { status: 404 };
        return { status: 200, data: { blobPath, url: signedUrl, displayFilename: 'Timeline.ai' } };
    };
    const result = JSON.parse(await pathway.executePathway({
        args: { operation: 'resolve', fileRef: inputUrl, waitForSync: true, fileAccessPlan: plan },
        resolver: {},
    }));
    t.is(calls, 2);
    t.true(result.success);
    t.is(result.file.url, signedUrl);
});

test.beforeEach(t => { t.context.get = axios.get; });
test.afterEach.always(t => { axios.get = t.context.get; });

for (const failure of ['timeout', 'missing']) {
    test.serial(`RESOLVE does not return an unverified URL after ${failure}`, async t => {
        let calls = 0;
        axios.get = async url => {
            calls++;
            t.is(new URL(url).searchParams.get('blobPath'), blobPath);
            if (failure === 'timeout') {
                throw Object.assign(new Error('timeout of 2000ms exceeded'), { code: 'ECONNABORTED' });
            }
            return { status: 404 };
        };

        const result = await resolve(inputUrl);

        t.false(result.success);
        t.falsy(result.file);
        t.false(JSON.stringify(result).includes(inputUrl));
        t.regex(result.message, /retry/i);
        t.is(calls, 1);
    });
}

test.serial('RESOLVE rejects references outside the authorized chat', async t => {
    axios.get = async () => { t.fail('An out-of-scope reference must not be requested'); };

    const result = await resolve(inputUrl.replace('/chat/', '/another-chat/'));

    t.false(result.success);
    t.falsy(result.file);
});

test.serial('RESOLVE does not certify an arbitrary external URL as a cloud file', async t => {
    axios.get = async () => { t.fail('An external URL must not trigger a catalog scan'); };

    const result = await resolve('https://example.com/timeline.ai');

    t.false(result.success);
    t.falsy(result.file);
});

for (const [kind, fileRef, operation] of [
    ['blob path', blobPath, 'resolve'],
    ['context reference', createContextFileRef('user', blobPath), 'resolve'],
    ['URL with an incorrect container', inputUrl.replace('cortexfiles-user', 'cortexfiles-typo'), 'resolve'],
    ['implicit operation', inputUrl, ''],
]) {
    test.serial(`RESOLVE preserves verified identity and the complete signed URL for ${kind}`, async t => {
        const signedUrl = `${inputUrl}?sp=r&se=2030-01-01T00%3A00%3A00Z&sig=a%2Bb%2Fc%3D`;
        const requests = [];
        axios.get = async url => {
            requests.push(new URL(url).searchParams);
            return { status: 200, data: {
                url: signedUrl,
                shortLivedUrl: signedUrl,
                blobPath,
                displayFilename: 'Timeline.ai',
                contentType: 'application/postscript',
                size: 1234,
            } };
        };

        const result = await resolve(fileRef, operation);

        t.true(result.success);
        t.is(result.file.url, signedUrl);
        t.is(result.file.blobPath, blobPath);
        t.is(result.file.fileRef, createContextFileRef('user', blobPath));
        t.is(result.file.workspacePath, `/workspace/files/${blobPath}`);
        t.is(result.file.displayFilename, 'Timeline.ai');
        t.is(result.file.size, 1234);
        t.is(requests.length, 1);
        t.is(requests[0].get('blobPath'), blobPath);
        t.is(requests[0].get('userId'), 'user');
        t.is(requests[0].get('chatId'), 'chat');
        t.is(requests[0].get('ensureBackup'), 'false');
        t.is(requests[0].get('includeMetadata'), 'false');
    });
}
