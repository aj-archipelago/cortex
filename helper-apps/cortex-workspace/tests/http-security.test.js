import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('HTTP file transfers require the workspace secret and share a bounded quota', async (t) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'workspace-http-security-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'canary.txt');
    await writeFile(file, 'workspace transfer canary');
    const reservation = createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const port = reservation.address().port;
    await new Promise(resolve => reservation.close(resolve));
    const secret = randomBytes(32).toString('hex');
    const child = spawn(process.execPath, [fileURLToPath(new URL('../server.js', import.meta.url))], {
        env: { ...process.env, PORT: String(port), WORKSPACE_SECRET: secret, WORKSPACE_DIR: directory },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(async () => {
        if (child.exitCode !== null) return;
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        await exited;
    });
    let output = '';
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Server did not start: ${output}`)), 10000);
        child.stdout.on('data', chunk => {
            output += chunk;
            if (output.includes('Workspace client listening')) {
                clearTimeout(timer);
                resolve();
            }
        });
        child.stderr.on('data', chunk => { output += chunk; });
        child.once('exit', code => { clearTimeout(timer); reject(new Error(`Server exited ${code}: ${output}`)); });
    });
    const origin = `http://127.0.0.1:${port}`;
    const download = `${origin}/download?path=${encodeURIComponent(file)}`;
    for (const headers of [{}, { 'x-workspace-secret': 'wrong' }]) {
        const response = await fetch(download, { headers });
        assert.equal(response.status, 401);
        await response.text();
    }
    const headers = { 'x-workspace-secret': secret };
    for (let i = 0; i < 120; i++) {
        const response = await fetch(download, { headers });
        assert.equal(response.status, 200);
        assert.equal(await response.text(), 'workspace transfer canary');
    }
    const limited = await fetch(download, { headers });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    await limited.text();
    const upload = await fetch(`${origin}/upload?path=${encodeURIComponent(path.join(directory, 'new.txt'))}`, {
        method: 'POST', headers, body: 'must not be written',
    });
    assert.equal(upload.status, 429);
    await upload.text();
    const unauthorized = await fetch(download);
    assert.equal(unauthorized.status, 401);
    await unauthorized.text();
});
