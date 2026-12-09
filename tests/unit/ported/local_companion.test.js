import test from 'ava';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile, symlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import http from 'node:http';
import Redis from 'ioredis';
import WebSocket from 'ws';
import { createRelay } from '../../../helper-apps/cortex-companion-relay/relay.js';
import {
    startCompanion,
    createLocalExecutor,
    validateServers,
    serviceOrigin,
} from '../../../helper-apps/concierge-companion/src/runtime.js';
import {
    createMcpToolDiscovery,
    closeMcpClients,
    callMcpTool,
    discoverMcpTools,
} from '../../../lib/mcpClient.js';
import { createMcpHttpServer } from '../../helpers/mcpHttpServer.js';
import {
    parseHandoff,
    inspectHandoff,
    pairedConfiguration,
} from '../../../helper-apps/concierge-companion/src/pairing.js';
import { startUpdates } from '../../../helper-apps/concierge-companion/src/updates.js';

import {
    desktopGrantStore, desktopStage, grantFor, permissionRecovery, permissionStep, withDesktopGrant,
} from '../../../helper-apps/concierge-companion/src/desktop-setup.js';
import { macPointerDriver } from '../../../helper-apps/concierge-companion/src/mac-pointer.js';

const adminKey = 'test-only-companion-admin-key-1234567890+/=';
async function until(predicate) {
    for (let i = 0; i < 150; i++) {
        if (await predicate()) return;
        await delay(20);
    }
    throw new Error('Condition not reached');
}
async function listen(server) {
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return `http://127.0.0.1:${server.address().port}`;
}
async function setup(t) {
    const directory = await mkdtemp(path.join(tmpdir(), 'companion-test-'));
    const socket = path.join(directory, 'redis.sock');
    const process = spawn(
        'redis-server',
        [
            '--port',
            '0',
            '--unixsocket',
            socket,
            '--save',
            '',
            '--appendonly',
            'no',
        ],
        { stdio: 'ignore' },
    );
    process.on('error', () => {});
    const redis = new Redis({
        path: socket,
        maxRetriesPerRequest: 1,
        retryStrategy: () => 20,
    });
    redis.on('error', () => {});
    await until(async () => {
        try {
            return await redis.ping();
        } catch {
            return false;
        }
    });
    const first = await createRelay({ redis, adminKey, rpcTimeout: 2000 });
    const second = await createRelay({ redis, adminKey, rpcTimeout: 2000 });
    const url = await listen(first.server);
    const otherUrl = await listen(second.server);
    const helpers = [];
    t.teardown(async () => {
        for (const helper of helpers) await helper.stop();
        await first.close();
        await second.close();
        await redis.quit();
        const exited = new Promise((resolve) => process.once('exit', resolve));
        process.kill('SIGTERM');
        await exited;
        await rm(directory, { recursive: true, force: true });
    });
    async function request(endpoint, body, token = adminKey, origin = url) {
        const res = await fetch(`${origin}${endpoint}`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
        });
        return { status: res.status, data: await res.json() };
    }
    return { request, url, otherUrl, helpers, redis };
}

test.serial(
    'real MCP round trip across relay replicas, ownership, replay and revocation',
    async (t) => {
        const { request, url, otherUrl, helpers } = await setup(t);
        const mcp = await createMcpHttpServer();
        t.teardown(() => mcp.close());
        const { data: pair } = await request(
            '/v1/pair/start',
            { name: 'Edit Mac' },
            '',
        );
        t.is(
            (
                await fetch(`${url}/v1/pair/status`, {
                    headers: { Authorization: `Bearer ${pair.token}` },
                })
            ).status,
            202,
        );
        t.is(
            (
                await request('/v1/admin/pair', {
                    owner: 'account:alice',
                    code: pair.code,
                })
            ).status,
            200,
        );
        t.is(
            (
                await request('/v1/admin/pair', {
                    owner: 'account:bob',
                    code: pair.code,
                })
            ).status,
            404,
        );
        t.is(
            (
                await request(
                    '/v1/admin/devices',
                    { owner: 'account:alice' },
                    'wrong-key',
                )
            ).status,
            401,
        );
        t.deepEqual(
            (await request('/v1/admin/devices', { owner: 'account:bob' })).data
                .devices,
            [],
        );
        const browserSocket = new WebSocket(
            url.replace('http:', 'ws:') + '/v1/connect',
            {
                origin: 'https://evil.example',
                headers: { Authorization: `Bearer ${pair.token}` },
            },
        );
        const rejected = new Promise((resolve) =>
            browserSocket.once('unexpected-response', (_req, res) => {
                res.resume();
                resolve(res.statusCode);
                browserSocket.terminate();
            }),
        );
        browserSocket.on('error', () => {});
        t.is(await rejected, 401);
        let status;
        const companion = startCompanion({
            relayUrl: url,
            token: pair.token,
            servers: [
                {
                    id: 'premiere',
                    name: 'Premiere',
                    type: 'streamable-http',
                    url: mcp.url,
                    headers: { Authorization: 'Bearer local-only-secret' },
                },
            ],
            onStatus: (value) => {
                status = value;
            },
        });
        helpers.push(companion);
        await until(() => status === 'connected');
        const devices = (
            await request(
                '/v1/admin/devices',
                { owner: 'account:alice' },
                adminKey,
                otherUrl,
            )
        ).data.devices;
        t.true(devices[0].online);
        t.false(JSON.stringify(devices).includes('local-only-secret'));
        t.deepEqual(devices[0].servers, [
            { id: 'premiere', name: 'Premiere', type: 'streamable-http' },
        ]);
        const { config } = (
            await request(
                '/v1/admin/config',
                { owner: 'account:alice' },
                adminKey,
                otherUrl,
            )
        ).data;
        const serverKey = Object.keys(config)[0];
        const grant = config[serverKey];
        t.is(
            (
                await request(
                    '/v1/rpc',
                    { ...grant, method: 'tools/list', serverId: 'unapproved' },
                    grant.token,
                )
            ).status,
            403,
        );
        t.is(
            (
                await request(
                    '/v1/rpc',
                    { ...grant, method: 'shell/exec' },
                    grant.token,
                )
            ).status,
            400,
        );
        const previous = process.env.CORTEX_COMPANION_RELAY_URL;
        process.env.CORTEX_COMPANION_RELAY_URL = otherUrl;
        t.teardown(() => {
            if (previous === undefined)
                delete process.env.CORTEX_COMPANION_RELAY_URL;
            else process.env.CORTEX_COMPANION_RELAY_URL = previous;
        });
        const discovery = createMcpToolDiscovery(JSON.stringify(config));
        t.deepEqual(discovery.serverKeys, [serverKey]);
        t.is(discovery.serverLabels[serverKey], 'Premiere (Edit Mac)');
        const tools = await discovery.discover(serverKey);
        t.truthy(tools.mcpToolCatalog[`${serverKey}__ping`]);
        const result = await callMcpTool(
            discovery.clients,
            `${serverKey}__ping`,
            {},
            'ping',
        );
        t.true(JSON.stringify(result).includes('pong'));
        t.is(mcp.requests.filter((m) => m === 'tools/call').length, 1);
        await closeMcpClients(discovery.clients);
        t.is(
            (
                await request('/v1/admin/revoke', {
                    owner: 'account:bob',
                    deviceId: pair.deviceId,
                })
            ).status,
            404,
        );
        t.is(
            (
                await request(
                    '/v1/admin/revoke',
                    { owner: 'account:alice', deviceId: pair.deviceId },
                    adminKey,
                    otherUrl,
                )
            ).status,
            200,
        );
        await until(() => status === 'unpaired');
        t.is(
            (
                await request(
                    '/v1/rpc',
                    { ...grant, method: 'tools/list' },
                    grant.token,
                )
            ).status,
            403,
        );
        t.is(
            (
                await fetch(`${url}/v1/pair/status`, {
                    headers: { Authorization: `Bearer ${pair.token}` },
                })
            ).status,
            401,
        );
        t.is(mcp.requests.filter((m) => m === 'tools/call').length, 1);
    },
);

test.serial(
    'connection loss reports an uncertain result and never replays an edit',
    async (t) => {
        const { request, url, helpers } = await setup(t);
        const { data: pair } = await request(
            '/v1/pair/start',
            { name: 'Editor' },
            '',
        );
        await request('/v1/admin/pair', { owner: 'alice', code: pair.code });
        let calls = 0;
        const ws = new WebSocket(url.replace('http:', 'ws:') + '/v1/connect', {
            headers: { Authorization: `Bearer ${pair.token}` },
        });
        helpers.push({ stop: async () => ws.terminate() });
        await new Promise((resolve) => {
            ws.once('open', resolve);
        });
        ws.send(
            JSON.stringify({
                type: 'hello',
                servers: [{ id: 'editor', name: 'Editor' }],
            }),
        );
        await new Promise((resolve) => ws.once('message', resolve));
        const grant = Object.values(
            (await request('/v1/admin/config', { owner: 'alice' })).data.config,
        )[0];
        ws.on('message', (raw) => {
            if (JSON.parse(raw).method === 'tools/call') {
                calls++;
                ws.terminate();
            }
        });
        const result = await request(
            '/v1/rpc',
            { ...grant, method: 'tools/call', params: { name: 'edit' } },
            grant.token,
        );
        t.is(result.status, 502);
        t.regex(result.data.error, /may have run/);
        await delay(100);
        t.is(calls, 1);
        t.is(
            (
                await request(
                    '/v1/rpc',
                    { ...grant, method: 'tools/list' },
                    grant.token,
                )
            ).status,
            409,
        );
    },
);

test('explicit network connectors allow HTTPS and private HTTP but reject unsafe targets', (t) => {
    for (const url of [
        'http://example.com/mcp',
        'http://169.254.169.254/mcp',
        'file:///tmp/mcp',
        'http://user:secret@localhost/mcp',
        'https://example.com/#secret',
        'http://[::ffff:a9fe:a9fe]/mcp',
    ]) {
        t.throws(() =>
            validateServers([
                { id: 'test', name: 'Test', type: 'streamable-http', url },
            ]),
        );
    }
    t.throws(() =>
        validateServers([
            { id: 'test', name: 'Test', type: 'stdio', command: 'npx' },
        ]),
    );
    t.throws(() => serviceOrigin('http://example.com'));
    t.throws(() => serviceOrigin('https://example.com/path'));
    t.is(
        validateServers([
            {
                id: 'test',
                name: 'Test',
                type: 'streamable-http',
                url: 'http://localhost:123/mcp',
            },
        ])[0].url,
        'http://127.0.0.1:123/mcp',
    );
    for (const url of [
        'https://example.com/mcp',
        'http://10.1.2.3/mcp',
        'http://editor.local/mcp',
        'http://[fd00::1]/mcp',
        'http://[::ffff:7f00:1]/mcp',
    ])
        t.is(
            validateServers([
                { id: 'test', name: 'Test', type: 'streamable-http', url },
            ])[0].type,
            'streamable-http',
        );
});

test.serial(
    'browser handoffs are encrypted, expire, cannot be replayed and preserve account boundaries',
    async (t) => {
        const { request, redis, url, otherUrl, helpers } = await setup(t);
        const site = 'https://concierge.example';
        const intent = {
            kind: 'server',
            name: 'Editor',
            url: 'http://localhost:3001/mcp',
            token: 'local-secret',
            command: '/bin/sh',
        };
        const { data: setupLink } = await request('/v1/admin/handoff', {
            owner: 'alice',
            site,
            account: 'Alice',
            intent,
        });
        const data = { ticket: setupLink.ticket, site };
        const ticketKey = `companion:handoff:${createHash('sha256').update(setupLink.ticket).digest('hex')}`;
        const stored = await redis.get(ticketKey);
        t.false(stored.includes('local-secret'));
        t.false(stored.includes('Alice'));
        t.is(
            (
                await request(
                    '/v1/handoff/inspect',
                    { ...data, site: 'https://other.example' },
                    '',
                )
            ).status,
            403,
        );
        const inspected = await request(
            '/v1/handoff/inspect',
            data,
            '',
            otherUrl,
        );
        t.is(inspected.data.account, 'Alice');
        t.is(inspected.data.intent.command, undefined);
        t.deepEqual(
            (await request('/v1/admin/devices', { owner: 'alice' })).data
                .devices,
            [],
        );
        const browser = await fetch(`${url}/v1/handoff/claim`, {
            method: 'POST',
            headers: { Origin: site, 'Content-Type': 'application/json' },
            body: JSON.stringify(data),
        });
        t.is(browser.status, 403);
        const concurrent = await Promise.all([
            request('/v1/handoff/claim', { ...data, name: 'My Mac' }, ''),
            request('/v1/handoff/claim', data, '', otherUrl),
        ]);
        t.deepEqual(concurrent.map((r) => r.status).sort(), [200, 410]);
        const paired = concurrent.find((r) => r.status === 200).data;
        let connection;
        helpers.push(
            startCompanion({
                relayUrl: url,
                token: paired.token,
                servers: [],
                onStatus: (value) => {
                    connection = value;
                },
            }),
        );
        await until(() => connection === 'connected');
        t.false(
            (
                await request('/v1/admin/handoff-status', {
                    owner: 'alice',
                    ticket: setupLink.ticket,
                })
            ).data.paired,
        );
        t.is(
            (
                await request(
                    '/v1/handoff/complete',
                    { ticket: setupLink.ticket },
                    paired.token,
                )
            ).status,
            200,
        );
        t.true(
            (
                await request(
                    '/v1/admin/handoff-status',
                    { owner: 'alice', ticket: setupLink.ticket },
                    adminKey,
                    otherUrl,
                )
            ).data.paired,
        );
        t.false(
            (
                await request('/v1/admin/handoff-status', {
                    owner: 'bob',
                    ticket: setupLink.ticket,
                })
            ).data.paired,
        );
        t.is((await request('/v1/handoff/inspect', data, '')).status, 410);
        const fresh = await request('/v1/admin/handoff', {
            owner: 'alice',
            site,
        });
        const reused = await request(
            '/v1/handoff/claim',
            { site, ticket: fresh.data.ticket },
            paired.token,
        );
        t.true(reused.data.reused);
        t.is(reused.data.deviceId, paired.deviceId);
        t.is(
            (await request('/v1/admin/devices', { owner: 'alice' })).data
                .devices.length,
            1,
        );
        const other = await request('/v1/admin/handoff', {
            owner: 'bob',
            site,
        });
        const isolated = await request(
            '/v1/handoff/claim',
            { site, ticket: other.data.ticket },
            paired.token,
        );
        t.false(isolated.data.reused);
        t.not(isolated.data.deviceId, paired.deviceId);
        t.deepEqual(
            (await request('/v1/admin/devices', { owner: 'bob' })).data
                .devices[0].servers,
            [],
        );
        const expired = await request('/v1/admin/handoff', {
            owner: 'alice',
            site,
        });
        await redis.pexpire(
            `companion:handoff:${createHash('sha256').update(expired.data.ticket).digest('hex')}`,
            1,
        );
        await delay(5);
        t.is(
            (
                await request(
                    '/v1/handoff/claim',
                    { site, ticket: expired.data.ticket },
                    '',
                )
            ).status,
            410,
        );
    },
);

test('native deep links accept only an origin and opaque ticket; approval does not happen during inspection', async (t) => {
    const ticket = 'a'.repeat(43);
    const link = `concierge-companion://connect?site=https%3A%2F%2Fconcierge.example&ticket=${ticket}`;
    t.deepEqual(parseHandoff(link), {
        conciergeUrl: 'https://concierge.example',
        ticket,
    });
    for (const invalid of [
        link + '&command=sh',
        link + '&ticket=bad',
        link + '#x',
        link.replace('connect?', 'exec?'),
        link.replace('https%3A', 'http%3A'),
        link.replace('connect?', 'user@connect?'),
    ])
        t.throws(() => parseHandoff(invalid));
    const calls = [];
    const request = async (origin, endpoint) => {
        calls.push([origin, endpoint]);
        return {
            data:
                endpoint === '/api/companion/config'
                    ? { enabled: true, relayUrl: 'https://relay.example' }
                    : {
                          site: 'https://concierge.example',
                          account: 'Alice',
                          intent: { kind: 'files' },
                      },
        };
    };
    const pending = await inspectHandoff(link, { request });
    t.is(pending.kind, 'files');
    t.deepEqual(
        calls.map((c) => c[1]),
        ['/api/companion/config', '/v1/handoff/inspect'],
    );
});

test('a new site cannot inherit enabled tools even if its relay claims reuse', (t) => {
    const previous = {
        conciergeUrl: 'https://concierge.example',
        relayUrl: 'https://relay.example',
        servers: [
            {
                id: 'files',
                name: 'Files',
                type: 'files',
                folders: ['/private/projects'],
            },
        ],
    };
    const response = {
        token: 'a'.repeat(43),
        deviceId: 'computer',
        reused: true,
    };
    const otherSite = {
        conciergeUrl: 'https://other.example',
        relayUrl: 'https://other-relay.example',
    };
    t.deepEqual(pairedConfiguration(previous, otherSite, response).servers, []);
    t.deepEqual(
        pairedConfiguration(previous, previous, response).servers,
        previous.servers,
    );
    t.deepEqual(
        pairedConfiguration(previous, previous, { ...response, reused: false })
            .servers,
        [],
    );
});

test('bundled files connector reads chosen folders and rejects paths and symlinks outside them', async (t) => {
    const folder = await mkdtemp(path.join(tmpdir(), 'companion-files-'));
    const outside = await mkdtemp(path.join(tmpdir(), 'companion-outside-'));
    t.teardown(() =>
        Promise.all([
            rm(folder, { recursive: true, force: true }),
            rm(outside, { recursive: true, force: true }),
        ]),
    );
    await writeFile(path.join(folder, 'test.txt'), 'chosen file');
    await writeFile(path.join(outside, 'private.txt'), 'not authorized');
    await symlink(outside, path.join(folder, 'escape'));
    const executor = createLocalExecutor([
        { id: 'files', name: 'Files', type: 'files', folders: [folder] },
    ]);
    t.teardown(() => executor.close());
    const call = (p) =>
        executor.execute({
            serverId: 'files',
            method: 'tools/call',
            params: { name: 'read_text_file', arguments: { path: p } },
            deadline: Date.now() + 10000,
        });
    t.is(
        (await call(path.join(folder, 'test.txt'))).content[0].text,
        'chosen file',
    );
    for (const target of [
        path.join(outside, 'private.txt'),
        path.join(folder, 'escape/private.txt'),
    ]) {
        const result = await call(target);
        t.true(result.isError);
        t.false(JSON.stringify(result).includes('not authorized'));
    }
});

test('updates are disabled for internal builds and never restart an active tool', async (t) => {
    const updater = new EventEmitter();
    let prepared = false;
    let checks = 0,
        installs = 0,
        busy = true;
    updater.checkForUpdates = async () => {
        checks++;
    };
    updater.quitAndInstall = () => {
        t.true(prepared);
        installs++;
    };
    const states = [];
    startUpdates({ updater, enabled: false, onStatus: (s) => states.push(s) });
    t.is(checks, 0);
    const updates = startUpdates({
        updater,
        enabled: true,
        isBusy: () => busy,
        beforeInstall: async () => {
            prepared = true;
        },
        onStatus: (s) => states.push(s),
    });
    t.teardown(() => updates.stop());
    t.is(checks, 1);
    t.true(updater.autoDownload);
    t.false(updater.allowDowngrade);
    updater.emit('update-downloaded');
    t.true(updater.autoInstallOnAppQuit);
    t.false(await updates.install());
    t.is(installs, 0);
    busy = false;
    t.true(await updates.install());
    t.is(installs, 1);
});

test('stdio server starts only from locally configured executable and returns its tool result', async (t) => {
    const fixture = fileURLToPath(
        new URL('../../fixtures/companion-stdio.mjs', import.meta.url),
    );
    const executor = createLocalExecutor([
        {
            id: 'editor',
            name: 'Editor',
            type: 'stdio',
            command: process.execPath,
            args: [fixture],
        },
    ]);
    t.teardown(() => executor.close());
    const result = await executor.execute({
        method: 'tools/call',
        serverId: 'editor',
        params: { name: 'ping', arguments: {} },
        deadline: Date.now() + 5000,
    });
    t.is(result.content[0].text, 'stdio pong');
    await t.throwsAsync(() =>
        executor.execute({
            method: 'shell/exec',
            serverId: 'editor',
            deadline: Date.now() + 5000,
        }),
    );
    await t.throwsAsync(() =>
        executor.execute({
            method: 'tools/call',
            serverId: 'other',
            deadline: Date.now() + 5000,
        }),
    );
});

test('local HTTP redirects cannot move tool calls or credentials to another host', async (t) => {
    const server = http.createServer((_req, res) =>
        res.writeHead(307, { Location: 'http://example.com/mcp' }).end(),
    );
    const url = await listen(server);
    t.teardown(() => {
        server.closeAllConnections();
        server.close();
    });
    const executor = createLocalExecutor([
        { id: 'test', name: 'Test', type: 'streamable-http', url },
    ]);
    t.teardown(() => executor.close());
    await t.throwsAsync(() =>
        executor.execute({
            method: 'tools/list',
            serverId: 'test',
            deadline: Date.now() + 3000,
        }),
    );
});

test('legacy local SSE transports initialize and return a tool result', async (t) => {
    let stream;
    const connections = new Set();
    const server = http.createServer(async (req, res) => {
        if (req.method === 'GET') {
            stream = res;
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(
                'event: endpoint\ndata: /messages?sessionId=local-test\n\n',
            );
            return;
        }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const message = JSON.parse(Buffer.concat(chunks).toString());
        res.writeHead(202).end();
        if (message.id === undefined) return;
        const result =
            message.method === 'initialize'
                ? {
                      protocolVersion: message.params.protocolVersion,
                      capabilities: { tools: {} },
                      serverInfo: { name: 'sse-test', version: '1' },
                  }
                : { content: [{ type: 'text', text: 'SSE pong' }] };
        stream.write(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n\n`,
        );
    });
    server.on('connection', (socket) => {
        connections.add(socket);
        socket.on('close', () => connections.delete(socket));
    });
    const url = await listen(server);
    const executor = createLocalExecutor([
        { id: 'test', name: 'Test', type: 'sse', url: `${url}/sse` },
    ]);
    t.teardown(async () => {
        await executor.close();
        for (const socket of connections) socket.destroy();
        await new Promise((resolve) => server.close(resolve));
    });
    const result = await executor.execute({
        method: 'tools/call',
        serverId: 'test',
        params: { name: 'ping' },
        deadline: Date.now() + 5000,
    });
    t.is(result.content[0].text, 'SSE pong');
});

test('long case-sensitive local tool names fit the model limit and invoke the original name', async (t) => {
    const originalName =
        'ReadPremiereTimelineWithAVeryLongCaseSensitiveNameForTheLocalTool';
    let called;
    const clients = new Map([
        [
            'local-0123456789ab',
            {
                localCompanion: true,
                connectTimestamp: Date.now(),
                client: {
                    listTools: async () => ({
                        tools: [
                            {
                                name: originalName,
                                inputSchema: { type: 'object', properties: {} },
                            },
                        ],
                    }),
                    callTool: async (params) => {
                        called = params.name;
                        return {
                            content: [{ type: 'text', text: 'timeline' }],
                        };
                    },
                },
            },
        ],
    ]);
    const discovered = await discoverMcpTools(clients);
    const key = Object.keys(discovered.entityTools)[0];
    t.true(key.length <= 64);
    await callMcpTool(
        clients,
        key,
        {},
        discovered.entityTools[key].mcpToolName,
    );
    t.is(called, originalName);
});

test('read-only folders filter write tools and block edits locally while read-write folders allow edits', async (t) => {
    const folder = await mkdtemp(path.join(tmpdir(), 'companion-ro-rw-'));
    t.teardown(() => rm(folder, { recursive: true, force: true }));
    await writeFile(path.join(folder, 'note.txt'), 'original');

    t.throws(() =>
        validateServers([
            {
                id: 'bad',
                name: 'Bad',
                type: 'files',
                folders: [folder],
                access: 'admin',
            },
        ]),
    );

    const roExecutor = createLocalExecutor([
        {
            id: 'ro-files',
            name: 'RO Files',
            type: 'files',
            folders: [folder],
            access: 'ro',
        },
        {
            id: 'rw-files',
            name: 'RW Files',
            type: 'files',
            folders: [folder],
            access: 'rw',
        },
    ]);
    t.teardown(() => roExecutor.close());

    const roTools = (
        await roExecutor.execute({
            serverId: 'ro-files',
            method: 'tools/list',
            params: {},
            deadline: Date.now() + 10000,
        })
    ).tools.map((tool) => tool.name);
    t.true(roTools.includes('read_text_file'));
    t.false(roTools.includes('write_file'));
    t.false(roTools.includes('edit_file'));

    const readResult = await roExecutor.execute({
        serverId: 'ro-files',
        method: 'tools/call',
        params: {
            name: 'read_text_file',
            arguments: { path: path.join(folder, 'note.txt') },
        },
        deadline: Date.now() + 10000,
    });
    t.is(readResult.content[0].text, 'original');

    await t.throwsAsync(
        () =>
            roExecutor.execute({
                serverId: 'ro-files',
                method: 'tools/call',
                params: {
                    name: 'write_file',
                    arguments: {
                        path: path.join(folder, 'note.txt'),
                        content: 'tampered',
                    },
                },
                deadline: Date.now() + 10000,
            }),
        { message: /read-only/i },
    );

    const writeResult = await roExecutor.execute({
        serverId: 'rw-files',
        method: 'tools/call',
        params: {
            name: 'write_file',
            arguments: {
                path: path.join(folder, 'note.txt'),
                content: 'updated',
            },
        },
        deadline: Date.now() + 10000,
    });
    t.falsy(writeResult.isError);
    const reread = await roExecutor.execute({
        serverId: 'ro-files',
        method: 'tools/call',
        params: {
            name: 'read_text_file',
            arguments: { path: path.join(folder, 'note.txt') },
        },
        deadline: Date.now() + 10000,
    });
    t.is(reread.content[0].text, 'updated');
});

test('LocalSSH always_ask supports deny, allow once, remember for session, clear, and bg/poll/jobs', async (t) => {
    const workdir = await mkdtemp(path.join(tmpdir(), 'companion-shell-'));
    t.teardown(() => rm(workdir, { recursive: true, force: true }));

    const prompts = [];
    let nextAnswer = 'deny';
    const executor = createLocalExecutor(
        [
            {
                id: 'local-shell',
                name: 'Local Shell',
                type: 'shell',
                permissionMode: 'always_ask',
                workingDirectory: workdir,
            },
        ],
        {
            confirmCommand: async (details) => {
                prompts.push(details);
                return nextAnswer;
            },
        },
    );
    t.teardown(() => executor.close());

    const listed = await executor.execute({
        serverId: 'local-shell',
        method: 'tools/list',
        params: {},
        deadline: Date.now() + 10000,
    });
    t.deepEqual(
        listed.tools.map((tool) => tool.name),
        ['LocalSSH'],
    );

    const run = (command, userMessage = 'Test command') =>
        executor.execute({
            serverId: 'local-shell',
            method: 'tools/call',
            params: {
                name: 'LocalSSH',
                arguments: { command, userMessage, icon: '🧪' },
            },
            deadline: Date.now() + 10000,
        });

    // Deny
    nextAnswer = 'deny';
    const denied = await run('echo blocked');
    t.true(denied.isError);
    t.true(JSON.parse(denied.content[0].text).denied);
    t.is(prompts.length, 1);

    // Allow once -> prompts again next time
    nextAnswer = 'once';
    const once1 = JSON.parse((await run('echo hello')).content[0].text);
    t.true(once1.success);
    t.is(once1.stdout.trim(), 'hello');
    t.is(prompts.length, 2);

    const once2 = JSON.parse((await run('echo hello')).content[0].text);
    t.true(once2.success);
    t.is(prompts.length, 3);

    // Allow for this session -> remembered without re-prompting
    nextAnswer = 'session';
    const sess1 = JSON.parse((await run('echo sticky')).content[0].text);
    t.true(sess1.success);
    t.is(prompts.length, 4);
    t.is(executor.sessionApprovalCount(), 1);

    const sess2 = JSON.parse((await run('echo sticky')).content[0].text);
    t.true(sess2.success);
    t.is(prompts.length, 4);

    // Clearing session approvals forces a new prompt
    executor.clearSessionApprovals();
    t.is(executor.sessionApprovalCount(), 0);
    nextAnswer = 'once';
    await run('echo sticky');
    t.is(prompts.length, 5);

    // Background job lifecycle: bg requires approval, poll & jobs do not
    nextAnswer = 'once';
    const bgStart = JSON.parse(
        (await run('bg echo bg-done', 'Start background job')).content[0].text,
    );
    t.true(bgStart.success);
    t.truthy(bgStart.processId);
    t.is(prompts.length, 6);

    await until(async () => {
        const polled = JSON.parse(
            (await run(`poll ${bgStart.processId}`, 'Poll job')).content[0].text,
        );
        return polled.status === 'completed';
    });
    const polled = JSON.parse(
        (await run(`poll ${bgStart.processId}`, 'Poll job')).content[0].text,
    );
    t.is(polled.stdout.trim(), 'bg-done');
    const jobsList = JSON.parse((await run('jobs', 'List jobs')).content[0].text);
    t.true(jobsList.jobs.some((j) => j.processId === bgStart.processId));
    t.is(prompts.length, 6);
});

test('LocalSSH always_allow runs without prompting and rejects invalid permission modes', async (t) => {
    t.throws(() =>
        validateServers([
            {
                id: 'local-shell',
                name: 'Local Shell',
                type: 'shell',
                permissionMode: 'yolo',
            },
        ]),
    );
    let prompted = false;
    const executor = createLocalExecutor(
        [
            {
                id: 'local-shell',
                name: 'Local Shell',
                type: 'shell',
                permissionMode: 'always_allow',
            },
        ],
        {
            confirmCommand: async () => {
                prompted = true;
                return 'deny';
            },
        },
    );
    t.teardown(() => executor.close());
    const res = JSON.parse(
        (
            await executor.execute({
                serverId: 'local-shell',
                method: 'tools/call',
                params: {
                    name: 'LocalSSH',
                    arguments: {
                        command: 'echo auto-ok',
                        userMessage: 'Echo test',
                    },
                },
                deadline: Date.now() + 10000,
            })
        ).content[0].text,
    );
    t.true(res.success);
    t.is(res.stdout.trim(), 'auto-ok');
    t.false(prompted);
});

test.serial(
    'LocalSSH auto_approve evaluates via relay /v1/shell/evaluate with approve, deny, ask fallback, and error fail-safe',
    async (t) => {
        const directory = await mkdtemp(
            path.join(tmpdir(), 'companion-eval-test-'),
        );
        const socket = path.join(directory, 'redis.sock');
        const redisProc = spawn(
            'redis-server',
            [
                '--port',
                '0',
                '--unixsocket',
                socket,
                '--save',
                '',
                '--appendonly',
                'no',
            ],
            { stdio: 'ignore' },
        );
        redisProc.on('error', () => {});
        const redis = new Redis({
            path: socket,
            maxRetriesPerRequest: 1,
            retryStrategy: () => 20,
        });
        redis.on('error', () => {});
        await until(async () => {
            try {
                return await redis.ping();
            } catch {
                return false;
            }
        });

        const evaluated = [];
        const relay = await createRelay({
            redis,
            adminKey,
            rpcTimeout: 5000,
            evaluateShell: async (payload) => {
                evaluated.push(payload);
                if (payload.command.includes('rm -rf')) {
                    return {
                        decision: 'deny',
                        risk: 'high',
                        reason: 'Destructive delete blocked',
                    };
                }
                if (payload.command.includes('npm install')) {
                    return {
                        decision: 'ask',
                        risk: 'medium',
                        reason: 'Package installation requires confirmation',
                    };
                }
                if (payload.command.includes('BOOM')) {
                    throw new Error('Model timeout');
                }
                return {
                    decision: 'approve',
                    risk: 'low',
                    reason: 'Safe read-only command',
                };
            },
        });
        const url = await listen(relay.server);
        const helpers = [];
        t.teardown(async () => {
            for (const h of helpers) await h.stop();
            await relay.close();
            await redis.quit();
            const exited = new Promise((resolve) =>
                redisProc.once('exit', resolve),
            );
            redisProc.kill('SIGTERM');
            await exited;
            await rm(directory, { recursive: true, force: true });
        });

        const req = async (endpoint, body, token = adminKey) => {
            const res = await fetch(`${url}${endpoint}`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify(body),
            });
            return { status: res.status, data: await res.json() };
        };

        const { data: pair } = await req('/v1/pair/start', { name: 'Mac' }, '');
        await req('/v1/admin/pair', { owner: 'alice', code: pair.code });

        // Browser origin must be rejected on /v1/shell/evaluate
        const browserRes = await fetch(`${url}/v1/shell/evaluate`, {
            method: 'POST',
            headers: {
                Origin: 'https://evil.example',
                Authorization: `Bearer ${pair.token}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ command: 'ls' }),
        });
        t.is(browserRes.status, 403);

        const prompts = [];
        let status;
        const companion = startCompanion({
            relayUrl: url,
            token: pair.token,
            servers: [
                {
                    id: 'local-shell',
                    name: 'Local Shell',
                    type: 'shell',
                    permissionMode: 'auto_approve',
                },
            ],
            confirmCommand: async (details) => {
                prompts.push(details);
                return details.command.includes('BOOM') ? 'deny' : 'once';
            },
            onStatus: (value) => {
                status = value;
            },
        });
        helpers.push(companion);
        await until(() => status === 'connected');

        const { config } = (await req('/v1/admin/config', { owner: 'alice' }))
            .data;
        const serverKey = Object.keys(config)[0];
        const previous = process.env.CORTEX_COMPANION_RELAY_URL;
        process.env.CORTEX_COMPANION_RELAY_URL = url;
        t.teardown(() => {
            if (previous === undefined)
                delete process.env.CORTEX_COMPANION_RELAY_URL;
            else process.env.CORTEX_COMPANION_RELAY_URL = previous;
        });

        const discovery = createMcpToolDiscovery(JSON.stringify(config));
        t.teardown(() => closeMcpClients(discovery.clients));
        await discovery.discover(serverKey);

        const callShell = async (command) => {
            try {
                const raw = await callMcpTool(
                    discovery.clients,
                    `${serverKey}__LocalSSH`,
                    { command, userMessage: `Run ${command}` },
                    'LocalSSH',
                );
                const text =
                    typeof raw === 'string'
                        ? raw
                        : raw?.content?.[0]?.text ||
                          raw?.result ||
                          JSON.stringify(raw);
                return JSON.parse(text);
            } catch (err) {
                const match = /\{[\s\S]*\}$/.exec(err.message || '');
                if (match) return JSON.parse(match[0]);
                throw err;
            }
        };

        // 1. Safe command -> auto-approved without prompting user
        const safe = await callShell('echo safe-run');
        t.true(safe.success);
        t.is(safe.stdout.trim(), 'safe-run');
        t.is(prompts.length, 0);

        // 2. High-risk command -> blocked by auto-approve without prompting or running
        const blocked = await callShell('rm -rf /tmp/fake');
        t.false(blocked.success);
        t.true(blocked.denied);
        t.is(blocked.via, 'auto_approve_deny');
        t.regex(blocked.error, /Destructive delete blocked/);
        t.is(prompts.length, 0);

        // 3. Medium-risk command -> falls back to user prompt with reason
        const asked = await callShell('echo npm install simulation');
        t.true(asked.success);
        t.is(prompts.length, 1);
        t.regex(prompts[0].reason, /Package installation/);

        // 4. Evaluator failure -> fails safe to user prompt (never auto-approves on error)
        const failedEval = await callShell('echo BOOM');
        t.false(failedEval.success);
        t.true(failedEval.denied);
        t.is(prompts.length, 2);
        t.is(evaluated.length, 4);
    },
);

test('sys_companion_shell_approve pathway and relay GraphQL evaluation work end-to-end', async (t) => {
    const pathway = (
        await import('../../../pathways/system/sys_companion_shell_approve.js')
    ).default;
    t.is(pathway.model, 'oai-gpt54-mini');
    t.true(pathway.json);
    t.false(pathway.enableCache);
    t.true(pathway.requestLoggingDisabled);

    const directory = await mkdtemp(
        path.join(tmpdir(), 'companion-gql-eval-test-'),
    );
    const socket = path.join(directory, 'redis.sock');
    const redisProc = spawn(
        'redis-server',
        [
            '--port',
            '0',
            '--unixsocket',
            socket,
            '--save',
            '',
            '--appendonly',
            'no',
        ],
        { stdio: 'ignore' },
    );
    redisProc.on('error', () => {});
    const redis = new Redis({
        path: socket,
        maxRetriesPerRequest: 1,
        retryStrategy: () => 20,
    });
    redis.on('error', () => {});
    await until(async () => {
        try {
            return await redis.ping();
        } catch {
            return false;
        }
    });

    const mockCortex = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const cmd = body?.variables?.command || '';
        const verdict = cmd.startsWith('ls')
            ? { decision: 'approve', risk: 'low', reason: 'Read-only listing' }
            : { decision: 'invalid_garbage', risk: 'weird', reason: 'Test' };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
            JSON.stringify({
                data: {
                    sys_companion_shell_approve: {
                        result: JSON.stringify(verdict),
                    },
                },
            }),
        );
    });
    const cortexUrl = await listen(mockCortex);
    const relay = await createRelay({ redis, adminKey, cortexUrl });
    const relayUrl = await listen(relay.server);
    t.teardown(async () => {
        await relay.close();
        mockCortex.closeAllConnections();
        await new Promise((r) => mockCortex.close(r));
        await redis.quit();
        const exited = new Promise((r) => redisProc.once('exit', r));
        redisProc.kill('SIGTERM');
        await exited;
        await rm(directory, { recursive: true, force: true });
    });

    const post = async (endpoint, body, token = adminKey) => {
        const res = await fetch(`${relayUrl}${endpoint}`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
        });
        return { status: res.status, data: await res.json() };
    };
    const { data: pair } = await post('/v1/pair/start', { name: 'Mac' }, '');
    await post('/v1/admin/pair', { owner: 'alice', code: pair.code });

    const ok = await post(
        '/v1/shell/evaluate',
        { command: 'ls -la', cwd: '/tmp', userMessage: 'List files' },
        pair.token,
    );
    t.is(ok.status, 200);
    t.is(ok.data.decision, 'approve');
    t.is(ok.data.risk, 'low');

    // Malformed/unknown model decision must fail safe to "ask"
    const normalized = await post(
        '/v1/shell/evaluate',
        { command: 'weird-cmd', cwd: '/tmp' },
        pair.token,
    );
    t.is(normalized.status, 200);
    t.is(normalized.data.decision, 'ask');
    t.is(normalized.data.risk, 'medium');
});

test('compactDiscoveredTools trims verbose schemas and drops duplicate filesystem aliases', async (t) => {
    const { compactDiscoveredTools } = await import(
        '../../../helper-apps/concierge-companion/src/runtime.js'
    );
    const compacted = compactDiscoveredTools(
        [
            {
                name: 'read_file',
                description: 'Deprecated alias for read_text_file.',
                inputSchema: { type: 'object', properties: {} },
            },
            {
                name: 'read_text_file',
                description:
                    'Read complete contents of a file from the file system as text. Handles various text encodings and provides detailed error messages if the file cannot be read. Use this tool when you need to examine the contents of a single file.',
                inputSchema: {
                    $schema: 'http://json-schema.org/draft-07/schema#',
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        path: {
                            type: 'string',
                            description: 'A'.repeat(200),
                        },
                    },
                    required: [],
                },
            },
            {
                name: 'list_directory',
                description: 'List files in a directory.',
                inputSchema: { type: 'object', properties: {} },
            },
            {
                name: 'list_directory_with_sizes',
                description: 'List files with sizes.',
                inputSchema: { type: 'object', properties: {} },
            },
        ],
        { isFiles: true },
    );

    t.deepEqual(
        compacted.map((tool) => tool.name),
        ['read_text_file', 'list_directory'],
    );
    t.true(compacted[0].description.length <= 160);
    t.is(compacted[0].inputSchema.$schema, undefined);
    t.is(compacted[0].inputSchema.additionalProperties, undefined);
    t.is(compacted[0].inputSchema.required, undefined);
    t.true(compacted[0].inputSchema.properties.path.description.length <= 100);
});

test('LocalSSH streams awaiting_approval progress over relay and reports explicit awaiting_user_approval on timeout', async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'companion-prog-'));
    const socket = path.join(directory, 'redis.sock');
    const redisProc = spawn(
        'redis-server',
        [
            '--port',
            '0',
            '--unixsocket',
            socket,
            '--save',
            '',
            '--appendonly',
            'no',
        ],
        { stdio: 'ignore' },
    );
    redisProc.on('error', () => {});
    const redis = new Redis({
        path: socket,
        maxRetriesPerRequest: 1,
        retryStrategy: () => 20,
    });
    redis.on('error', () => {});
    await until(async () => {
        try {
            return await redis.ping();
        } catch {
            return false;
        }
    });
    const adminKey = 'b'.repeat(40);
    const relay = await createRelay({ redis, adminKey, namespace: 'prog' });
    const relayUrl = await listen(relay.server);

    const previous = process.env.CORTEX_COMPANION_RELAY_URL;
    process.env.CORTEX_COMPANION_RELAY_URL = relayUrl;

    let companion;
    t.teardown(async () => {
        if (previous === undefined)
            delete process.env.CORTEX_COMPANION_RELAY_URL;
        else process.env.CORTEX_COMPANION_RELAY_URL = previous;
        await companion?.stop();
        await relay.close();
        await redis.quit();
        const exited = new Promise((r) => redisProc.once('exit', r));
        redisProc.kill('SIGTERM');
        await exited;
        await rm(directory, { recursive: true, force: true });
    });

    const post = async (endpoint, body, token = adminKey) => {
        const res = await fetch(`${relayUrl}${endpoint}`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
        });
        return { status: res.status, data: await res.json() };
    };

    const { data: pair } = await post('/v1/pair/start', { name: 'MacBook' }, '');
    await post('/v1/admin/pair', { owner: 'alice', code: pair.code });

    let status = '';
    companion = startCompanion({
        relayUrl,
        token: pair.token,
        servers: [
            {
                id: 'shell-1',
                name: 'Shell',
                type: 'shell',
                permissionMode: 'always_ask',
                workingDirectory: directory,
            },
        ],
        onStatus(s) {
            status = s;
        },
        confirmCommand: async ({ signal }) => {
            await new Promise((resolve) => setTimeout(resolve, 60));
            return signal?.aborted ? 'timeout' : 'once';
        },
    });
    await until(() => status === 'connected');

    const { data: cfg } = await post('/v1/admin/config', { owner: 'alice' });
    const serverKey = Object.keys(cfg.config)[0];
    t.is(serverKey, 'computer_shell');

    const discovery = createMcpToolDiscovery(JSON.stringify(cfg.config));
    t.teardown(() => closeMcpClients(discovery.clients));
    const discovered = await discovery.discover(serverKey);
    const toolEntry = discovered.entityTools['computer_shell__localssh'];
    t.is(toolEntry.definition.icon, '💻');
    t.is(toolEntry.definition.defaultUserMessage, 'Running local command');

    const progressEvents = [];
    const res = await callMcpTool(
        discovery.clients,
        'computer_shell__localssh',
        { command: 'echo hello-progress', userMessage: 'Print greeting' },
        'LocalSSH',
        {
            onProgress(event) {
                progressEvents.push(event);
            },
        },
    );
    const parsed = JSON.parse(res.result);
    t.true(parsed.success);
    t.is(parsed.stdout.trim(), 'hello-progress');
    t.is(parsed.stderr, undefined);
    t.is(parsed.timedOut, undefined);
    t.is(progressEvents.length, 1);
    t.is(progressEvents[0].status, 'awaiting_approval');
    t.is(progressEvents[0].userMessage, 'Print greeting');

    // Direct executor timeout test: never runs command and signals awaiting_user_approval
    const { createLocalShellExecutor } = await import(
        '../../../helper-apps/concierge-companion/src/shell.js'
    );
    let aborted = false;
    const shellExec = createLocalShellExecutor({
        permissionMode: 'always_ask',
        workingDirectory: directory,
        confirmCommand: ({ signal }) =>
            new Promise((resolve) => {
                signal?.addEventListener('abort', () => {
                    aborted = true;
                    resolve('timeout');
                });
            }),
    });
    const timeoutRes = await shellExec.callTool(
        {
            name: 'LocalSSH',
            arguments: { command: 'echo never', userMessage: 'Should wait' },
        },
        { deadline: Date.now() + 5500 },
    );
    const timeoutPayload = JSON.parse(timeoutRes.content[0].text);
    t.true(aborted);
    t.false(timeoutPayload.success);
    t.false(timeoutPayload.ran);
    t.is(timeoutPayload.status, 'awaiting_user_approval');
    t.is(timeoutPayload.via, 'approval_timeout');
    await shellExec.close();
});

for (const mode of ['always_ask', 'auto_approve']) {
    test(`closing Companion cancels pending ${mode} authorization`, async (t) => {
        const { createLocalShellExecutor } = await import('../../../helper-apps/concierge-companion/src/shell.js');
        let release;
        let pendingSignal;
        const pending = (signal) => {
            pendingSignal = signal;
            return new Promise(resolve => { release = resolve; });
        };
        const executor = createLocalShellExecutor({
            permissionMode: mode,
            confirmCommand: ({ signal }) => pending(signal),
            evaluateCommand: (_, signal) => pending(signal),
        });
        const request = executor.callTool({
            name: 'LocalSSH',
            arguments: { command: mode === 'auto_approve' ? 'bg unused' : 'unused' },
        });
        const stopped = t.throwsAsync(request, { message: 'Companion stopped' });
        await executor.close();
        await stopped;
        t.true(pendingSignal.aborted);
        release(mode === 'auto_approve' ? { decision: 'approve' } : 'session');
        await Promise.resolve();
        t.is(executor.sessionApprovalCount(), 0);
    });
}

test('a synchronous stop during the pending notification also cancels the native prompt', async t => {
    const { createLocalShellExecutor } = await import('../../../helper-apps/concierge-companion/src/shell.js');
    let prompted = false;
    const executor = createLocalShellExecutor({
        onApprovalPending: () => executor.close(),
        confirmCommand: () => { prompted = true; return 'session'; },
    });
    await t.throwsAsync(executor.callTool({ name: 'LocalSSH', arguments: { command: 'unused' } }), { message: 'Companion stopped' });
    t.false(prompted);
    t.is(executor.sessionApprovalCount(), 0);
});

function testDesktop() {
    const display = {
        id: 12,
        bounds: { x: -1600, y: 0, width: 1600, height: 900 },
        scaleFactor: 2,
        rotation: 0,
    };
    const events = [];
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const driver = {
        moveMouse: (x, y) => events.push(['move', x, y]),
        clickAt: (p, button, twice) => events.push(['click', p.x, p.y, button, twice]),
        toggleAt: (_p, state, button) => events.push([state, button]),
        dragMouse: (x, y) => events.push(['drag', x, y]),
    };
    const desktop = {
        displays: () => [display],
        primary: () => display,
        nativePoint: (_display, pos) => pos,
        authorize: async () => true,
        sharingChanged: (state) => events.push(['sharing', state]),
        checkAvailable() {},
        input: () => driver,
        capture: async () => ({ image, width: 800, height: 450 }),
    };
    return { desktop, events, image, display };
}

test.serial(
    'paired desktop sends image input through Cortex and rejects stale coordinates',
    async (t) => {
        const { request, url, otherUrl, helpers } = await setup(t);
        const { data: pair } = await request(
            '/v1/pair/start',
            { name: 'Desktop' },
            '',
        );
        await request('/v1/admin/pair', {
            owner: 'desktop-owner',
            code: pair.code,
        });
        const { desktop, events, image, display } = testDesktop();
        let status;
        const companion = startCompanion({
            relayUrl: url,
            token: pair.token,
            desktop,
            servers: [
                {
                    id: 'local-desktop',
                    name: 'Desktop control',
                    type: 'computer',
                },
            ],
            onStatus: (s) => {
                status = s;
            },
        });
        helpers.push(companion);
        await until(() => status === 'connected');
        const cfg = (
            await request('/v1/admin/config', { owner: 'desktop-owner' })
        ).data.config;
        const previous = process.env.CORTEX_COMPANION_RELAY_URL;
        process.env.CORTEX_COMPANION_RELAY_URL = otherUrl;
        const discovery = createMcpToolDiscovery(JSON.stringify(cfg));
        t.teardown(async () => {
            await closeMcpClients(discovery.clients);
            if (previous === undefined)
                delete process.env.CORTEX_COMPANION_RELAY_URL;
            else process.env.CORTEX_COMPANION_RELAY_URL = previous;
        });
        const tools = await discovery.discover('computer_desktop');
        const name = 'computer_desktop__computer';
        t.truthy(tools.entityTools[name]);
        const call = (args) =>
            callMcpTool(discovery.clients, name, args, 'Computer');
        desktop.authorize = async () => false;
        await t.throwsAsync(call({ action: 'screenshot' }), {
            message: /declined/,
        });
        t.deepEqual(events, []);
        desktop.authorize = async () => true;
        // Electron's desktopCapturer can reject with a string from native code.
        const capture = desktop.capture;
        desktop.capture = () => Promise.reject('Failed to get sources.');
        await t.throwsAsync(call({ action: 'screenshot' }), {
            message: /Failed to get sources/,
        });
        desktop.capture = capture;
        const first = await call({ action: 'screenshot' });
        t.deepEqual(first.toolImages, [image.toString('base64')]);
        const meta = JSON.parse(first.result);
        t.is(meta.width, 800);
        t.false(first.result.includes(image.toString('base64')));
        const input = {
            action: 'click',
            frame_id: meta.frame_id,
            x: 100,
            y: 25,
        };
        const second = await call(input);
        t.deepEqual(events, [
            ['sharing', true],
            ['move', -1399, 51],
            ['click', -1399, 51, 'left', false],
        ]);
        await t.throwsAsync(call(input), { message: /new screenshot/ });
        display.rotation = 90;
        await t.throwsAsync(
            call({ ...input, frame_id: JSON.parse(second.result).frame_id }),
            { message: /Display configuration changed/ },
        );
        companion.stopComputer();
        t.deepEqual(events.at(-1), ['sharing', false]);
        await t.throwsAsync(call(input), { message: /new screenshot/ });
    },
);

test('stopping a desktop drag releases the button and invalidates the frame', async (t) => {
    const { createComputerSession } = await import(
        '../../../helper-apps/concierge-companion/src/computer.js'
    );
    const { desktop, events } = testDesktop();
    const computer = createComputerSession(desktop);
    const call = (args) =>
        computer.call({ name: 'Computer', arguments: args }, Date.now() + 3000);
    const frame = await call({ action: 'screenshot' });
    const frame_id = JSON.parse(frame.content[0].text).frame_id;
    const path = [
        { x: 10, y: 10 },
        { x: 12, y: 12 },
        { x: 15, y: 16 },
    ];
    const drag = call({ action: 'drag', frame_id, path });
    await t.throwsAsync(call({ action: 'screenshot' }), {
        message: /in progress/,
    });
    computer.stop();
    await t.throwsAsync(drag, { message: /Input may have run/ });
    t.deepEqual(events.slice(-3), [
        ['down', 'left'],
        ['sharing', false],
        ['up', 'left'],
    ]);
    await t.throwsAsync(call({ action: 'drag', frame_id, path }), {
        message: /new screenshot/,
    });
});

test('revocation during desktop authorization or capture never releases a screenshot', async (t) => {
    const { createComputerSession } = await import(
        '../../../helper-apps/concierge-companion/src/computer.js'
    );
    for (const stage of ['authorize', 'capture']) {
        const { desktop, events } = testDesktop();
        const original = desktop[stage];
        let unblock;
        desktop[stage] = async () => {
            await new Promise((resolve) => {
                unblock = resolve;
            });
            return original();
        };
        const computer = createComputerSession(desktop);
        const call = computer.call(
            { name: 'Computer', arguments: { action: 'screenshot' } },
            Date.now() + 3000,
        );
        await until(() => Boolean(unblock));
        computer.stop();
        unblock();
        await t.throwsAsync(call);
        t.false(events.at(-1)?.[1] === true);
    }
});


test('desktop setup survives restart and revocation without reopening the keychain', async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'desktop-consent-'));
    t.teardown(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'desktop.enc');
    const keys = { isEncryptionAvailable: () => true, encryptString: s => Buffer.from(s), decryptString: buf => buf.toString() };
    const store = desktopGrantStore(file, keys);
    const legacy = { token: 'a'.repeat(43), deviceId: 'one', relayUrl: 'https://relay.test', conciergeUrl: 'https://site.test',
        servers: [{ id: 'local-desktop', name: 'Desktop', type: 'computer' }] };
    const stage = current => desktopStage(withDesktopGrant(current, desktopGrantStore(file, keys).read()));
    t.is(stage(legacy), 'off');
    t.deepEqual(withDesktopGrant(legacy, undefined).servers, []);
    store.write(grantFor(legacy, 'setup'));
    t.is(stage(legacy), 'setup');
    t.deepEqual(withDesktopGrant(legacy, store.read()).servers, []);
    const allowed = grantFor(legacy, 'allowed');
    store.write(allowed);
    t.is(stage(legacy), 'allowed');
    t.is(withDesktopGrant(legacy, store.read()).servers.length, 1);
    for (const change of [{ token: '' }, { deviceId: 'two' }, { relayUrl: 'https://new-relay.test' }, { conciergeUrl: 'https://other-site.test' }])
        t.is(stage({ ...legacy, ...change }), 'off');
    const reused = { reused: true, token: 'b'.repeat(43), deviceId: 'one' };
    const original = withDesktopGrant(legacy, allowed);
    t.is(desktopStage(pairedConfiguration(original, legacy, reused)), 'allowed');
    t.is(desktopStage(pairedConfiguration(original, legacy, { ...reused, reused: false })), 'off');
    t.is(desktopStage(pairedConfiguration(original, legacy, { ...reused, deviceId: 'two' })), 'off');
    keys.isEncryptionAvailable = () => false;
    t.throws(() => store.write(allowed), { message: /keychain/ });
    store.write(undefined);
    t.is(stage(legacy), 'off');
    t.deepEqual([[false, false], [false, true], [true, false], [true, true]].map(([screen, input]) => permissionStep(screen, input)), ['screen', 'screen', 'input', 'ready']);
});

test('a Mac switch that stays enabled but unusable gets a new grant only after a scoped restart check', async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'companion-stale-switch-'));
    t.teardown(() => rm(dir, { recursive: true, force: true }));
    const keys = { isEncryptionAvailable: () => true, encryptString: s => Buffer.from(s), decryptString: b => b.toString() };
    const file = path.join(dir, 'desktop.enc');
    const store = () => desktopGrantStore(file, keys);
    const pairing = { token: 'paired', deviceId: 'mac', conciergeUrl: 'https://site.test', relayUrl: 'https://relay.test', servers: [] };
    const grant = grantFor(pairing, 'setup');
    store().write(grant);
    const recovery = (step, requested, failed = false) => permissionRecovery(step, requested, store().read().restartChecked, failed, true);
    t.is(recovery('screen'), null);
    t.is(recovery('screen', 'screen'), 'relaunch');
    store().write({ ...grant, restartChecked: 'screen' });
    t.is(recovery('screen'), 'renew');
    t.is(recovery('input'), null);
    t.is(recovery('input', 'input'), 'relaunch');
    t.is(recovery('ready', 'ready'), null);
    t.is(recovery('ready', 'ready', true), 'relaunch');
    store().write({ ...grant, restartChecked: 'ready' });
    t.is(recovery('ready', 'ready', true), 'renew');
    t.deepEqual(withDesktopGrant(pairing, store().read()).servers, []);
    t.is(permissionRecovery('screen', 'screen', 'screen', false, false), 'relaunch');
});

test('a Retina ultrawide screenshot targets signed display points, including each double-click event', async t => {
    const { createComputerSession } = await import('../../../helper-apps/concierge-companion/src/computer.js');
    const { desktop, display, image } = testDesktop();
    display.bounds = { x: -3840, y: -1080, width: 3840, height: 1080 };
    desktop.capture = () => ({ width: 1600, height: 450, image });
    const posted = [];
    let cursor = { x: 0, y: 0 };
    const driver = macPointerDriver({}, { postPointer(kind, x, y, button, count) {
        cursor = { x, y };
        posted.push([kind, x, y, button, count]);
    } });
    desktop.input = () => driver;
    desktop.cursor = () => cursor;
    const session = createComputerSession(desktop);
    const step = async args => JSON.parse((await session.call({ name: 'Computer', arguments: args }, Date.now() + 5000)).content[0].text);
    let frame = await step({ action: 'screenshot' });
    t.is(frame.cursor, null);
    for (const [x, y, globalX, globalY] of [[0, 0, -3839, -1079], [784, 225, -1958, -539], [1599, 449, -2, -2]]) {
        posted.length = 0;
        frame = await step({ action: 'double_click', frame_id: frame.frame_id, x, y });
        t.deepEqual(frame.cursor, { x, y });
        t.deepEqual(posted, [[0, 0], [1, 1], [2, 1], [1, 2], [2, 2]].map(([kind, count]) => [kind, globalX, globalY, 0, count]));
    }
    session.stop();
});
