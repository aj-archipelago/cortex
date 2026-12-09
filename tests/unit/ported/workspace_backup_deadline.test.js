import test from 'ava';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDecipheriv } from 'node:crypto';

const directory = await mkdtemp(join(tmpdir(), 'checkpoint-deadline-'));
process.env.WORKSPACE_DIR = directory;
process.env.WORKSPACE_CHECKPOINT_COMPRESSION = 'gzip';
const { uploadStreamingBackupToUrl, __testables } = await import('../../../helper-apps/cortex-workspace/lib/system.js');
await writeFile(join(directory, 'document.txt'), 'preserve this workspace document');
test.after.always(async () => { await rm(directory, { recursive: true, force: true }); });
const key = Buffer.alloc(32, 7);
const encryption = { algorithm: 'aes-256-gcm', keyBase64: key.toString('base64'), keyId: 'fixture-key' };
const url = 'https://fixture.blob.core.windows.net/container/candidate?sig=do-not-log';
const stalled = signal => new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});

test.serial('successful encrypted upload remains a readable archive with authentication metadata', async t => {
    const blocks = [], commits = [];
    __testables.setBlockUploadRunnerForTest(async event => {
        if (event.type === 'block') blocks.push(event.chunk);
        else commits.push(event);
    });
    try {
        const result = await uploadStreamingBackupToUrl(url, { fixture: 'yes' }, encryption);
        t.falsy(result.error); t.is(commits.length, 1);
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(result.encryption.ivBase64, 'base64'));
        decipher.setAuthTag(Buffer.from(commits[0].metadata.checkpointEncryptionTag, 'base64'));
        const archive = Buffer.concat([decipher.update(Buffer.concat(blocks)), decipher.final()]);
        const document = execFileSync('tar', ['-xzOf', '-', './document.txt'], { input: archive });
        t.is(document.toString(), 'preserve this workspace document');
        t.is(result.sizeBytes, Buffer.concat(blocks).length);
        t.is(commits[0].metadata.fixture, 'yes');
    } finally { __testables.setBlockUploadRunnerForTest(null); }
});

for (const phase of ['block', 'commit']) {
    test.serial(`overall deadline cancels a stalled ${phase} without reporting success`, async t => {
        let observed = false, commits = 0;
        __testables.setBlockUploadRunnerForTest(async event => {
            if (event.type === 'commit') commits++;
            if (event.type === phase) { observed = true; await stalled(event.signal); }
        });
        try {
            const started = Date.now();
            const result = await uploadStreamingBackupToUrl(url, {}, encryption, { timeoutMs: 500 });
            t.true(observed); t.regex(result.error, /deadline exceeded/);
            t.true(Date.now() - started < 2000);
            if (phase === 'block') t.is(commits, 0);
        } finally { __testables.setBlockUploadRunnerForTest(null); }
    });
}

test.serial('client cancellation aborts the pending upload and prevents final commit', async t => {
    const controller = new AbortController();
    let commits = 0;
    __testables.setBlockUploadRunnerForTest(async event => {
        if (event.type === 'commit') commits++;
        else { controller.abort(new Error('client disconnected')); await stalled(event.signal); }
    });
    try {
        const result = await uploadStreamingBackupToUrl(url, {}, encryption, { signal: controller.signal });
        t.regex(result.error, /client disconnected/); t.is(commits, 0);
    } finally { __testables.setBlockUploadRunnerForTest(null); }
});

test.serial('each storage request has its own deadline and receives caller cancellation', async t => {
    const original = globalThis.fetch;
    globalThis.fetch = async (_url, options) => stalled(options.signal);
    try {
        await t.throwsAsync(() => __testables.checkpointFetch(url, { method: 'PUT' }, undefined, 30), { message: 'Checkpoint storage request timed out' });
        const controller = new AbortController();
        const pending = __testables.checkpointFetch(url, { method: 'PUT' }, controller.signal, 10000);
        controller.abort(new Error('caller cancelled'));
        await t.throwsAsync(() => pending, { message: 'caller cancelled' });
    } finally { globalThis.fetch = original; }
});


test.serial('checkpoint requests reject non-Blob destinations before touching the network and disable redirects', async t => {
    const original = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = async (destination, options) => {
        requests++;
        t.is(destination.hostname, 'fixture.blob.core.windows.net');
        t.is(options.redirect, 'error');
        return { ok: true };
    };
    try {
        for (const target of [
            'https://127.0.0.1/secret', 'https://169.254.169.254/metadata',
            'https://example.com/blob.core.windows.net', 'https://fixture.blob.core.windows.net.attacker.test/',
            'https://fixture.blob.core.windows.net@attacker.test/', 'http://fixture.blob.core.windows.net/',
            'https://fixture.blob.core.windows.net:8443/', 'https://attacker@fixture.blob.core.windows.net/',
            'https://fixture.blob.core.windows.net/#fragment', 'https://fixture.other.blob.core.windows.net/',
        ]) await t.throwsAsync(() => __testables.checkpointFetch(target, { method: 'PUT' }));
        t.is(requests, 0);
        await __testables.checkpointFetch(url, { method: 'PUT' });
        t.is(requests, 1);
    } finally { globalThis.fetch = original; }
});


test('checkpoint URL reconstruction preserves encoded blob paths and signed query bytes', t => {
    const source = 'https://fixture.blob.core.windows.net/container/folder/a%20b%2Fc%252Fd.tar.gz?sp=cw&sig=a%2Bb%2Fc%3D&se=2026-10-25T00%3A00%3A00Z';
    const result = __testables.checkpointUploadUrl(source);
    t.is(result.toString(), source);
    t.is(result.hostname, 'fixture.blob.core.windows.net');
});
