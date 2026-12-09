import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import WebSocket from 'ws';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalShellExecutor, SHELL_PERMISSION_MODES } from './shell.js';

import { computerTool, createComputerSession } from './computer.js';

export const READ_ONLY_FILE_TOOLS = new Set([
    'read_file',
    'read_text_file',
    'read_media_file',
    'read_multiple_files',
    'list_directory',
    'list_directory_with_sizes',
    'directory_tree',
    'search_files',
    'get_file_info',
    'list_allowed_directories',
]);

function compactText(text, maxLen) {
    if (typeof text !== 'string') return '';
    const single = text.replace(/\s+/g, ' ').trim();
    if (single.length <= maxLen) return single;
    const sentenceEnd = single.indexOf('. ');
    if (sentenceEnd > 20 && sentenceEnd + 1 <= maxLen) {
        return single.slice(0, sentenceEnd + 1);
    }
    return `${single.slice(0, maxLen - 1).trimEnd()}…`;
}

function compactSchema(schema) {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
        return schema;
    }
    const out = {};
    for (const [k, v] of Object.entries(schema)) {
        if (k === '$schema' || (k === 'additionalProperties' && v === false)) {
            continue;
        }
        if (k === 'required' && Array.isArray(v) && v.length === 0) {
            continue;
        }
        if (k === 'description' && typeof v === 'string') {
            out[k] = compactText(v, 100);
        } else if (k === 'properties' && v && typeof v === 'object') {
            out[k] = Object.fromEntries(
                Object.entries(v).map(([pk, pv]) => [pk, compactSchema(pv)]),
            );
        } else if (k === 'items' && v && typeof v === 'object') {
            out[k] = compactSchema(v);
        } else {
            out[k] = v;
        }
    }
    return out;
}

export function compactDiscoveredTools(tools, { isFiles = false } = {}) {
    if (!Array.isArray(tools)) return tools;
    const names = new Set(tools.map((t) => t?.name).filter(Boolean));
    return tools
        .filter((tool) => {
            if (!tool?.name) return false;
            // Drop deprecated/redundant filesystem aliases to save context tokens.
            if (isFiles && tool.name === 'read_file' && names.has('read_text_file')) {
                return false;
            }
            if (
                isFiles &&
                tool.name === 'list_directory_with_sizes' &&
                names.has('list_directory')
            ) {
                return false;
            }
            return true;
        })
        .map((tool) => ({
            name: tool.name,
            ...(tool.description
                ? { description: compactText(tool.description, 160) }
                : {}),
            ...(tool.inputSchema
                ? { inputSchema: compactSchema(tool.inputSchema) }
                : {}),
        }));
}

function localHost(hostname) {
    let host = hostname.toLowerCase();
    const mapped = host.match(/^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/);
    if (mapped) {
        const high = parseInt(mapped[1], 16),
            low = parseInt(mapped[2], 16);
        host = `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
    }
    return {
        host,
        local:
            host === 'localhost' ||
            host.endsWith('.localhost') ||
            host.endsWith('.local') ||
            (!host.includes('.') && !host.includes(':')) ||
            host === '[::1]' ||
            /^\[f[cd][0-9a-f]{2}:/.test(host) ||
            /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(
                host,
            ),
    };
}

export function connectorUrl(value) {
    const url = new URL(value);
    const { host, local } = localHost(url.hostname);
    if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.hash ||
        /^169\.254\./.test(host) ||
        host === '0.0.0.0' ||
        host === '[::]' ||
        host.startsWith('[fe80:') ||
        (url.protocol === 'http:' && !local)
    )
        throw new Error(
            'Use HTTPS for internet servers or a local network address',
        );
    if (host === 'localhost') url.hostname = '127.0.0.1';
    return url;
}

export function validateServers(servers) {
    if (!Array.isArray(servers) || servers.length > 30)
        throw new Error('Choose up to 30 connectors');
    const ids = new Set();
    return servers.map((server) => {
        if (!/^[a-zA-Z0-9_-]{1,80}$/.test(server.id) || ids.has(server.id))
            throw new Error('Each server needs a unique ID');
        ids.add(server.id);
        if (typeof server.name !== 'string' || !server.name.trim())
            throw new Error('Server name is required');
        if (server.type === 'files') {
            if (
                !Array.isArray(server.folders) ||
                !server.folders.length ||
                server.folders.length > 20 ||
                server.folders.some(
                    (p) => typeof p !== 'string' || !path.isAbsolute(p),
                )
            )
                throw new Error('Choose folders on this computer');
            const access = server.access === undefined ? 'rw' : server.access;
            if (!['ro', 'rw'].includes(access))
                throw new Error('Folder access must be read-only or read-write');
            return {
                id: server.id,
                name: server.name.slice(0, 100),
                type: 'files',
                folders: server.folders,
                access,
            };
        }
        if (server.type === 'computer') {
            return {
                id: server.id,
                name: server.name.slice(0, 100),
                type: 'computer',
            };
        }
        if (server.type === 'shell') {
            const permissionMode =
                server.permissionMode === undefined
                    ? 'always_ask'
                    : server.permissionMode;
            if (!SHELL_PERMISSION_MODES.includes(permissionMode))
                throw new Error(
                    'Shell permission mode must be always_ask, auto_approve, or always_allow',
                );
            if (
                server.workingDirectory !== undefined &&
                server.workingDirectory !== '' &&
                (typeof server.workingDirectory !== 'string' ||
                    !path.isAbsolute(server.workingDirectory))
            )
                throw new Error('Working directory must be an absolute path');
            return {
                id: server.id,
                name: server.name.slice(0, 100),
                type: 'shell',
                permissionMode,
                workingDirectory: server.workingDirectory || '',
            };
        }
        if (server.type === 'stdio') {
            if (
                !path.isAbsolute(server.command || '') ||
                !Array.isArray(server.args || []) ||
                (server.args || []).some((a) => typeof a !== 'string')
            )
                throw new Error(
                    'Use an absolute executable path and an argument array',
                );
            if (
                server.env &&
                (typeof server.env !== 'object' ||
                    Array.isArray(server.env) ||
                    Object.values(server.env).some(
                        (v) => typeof v !== 'string',
                    ))
            )
                throw new Error('Environment values must be strings');
            return {
                id: server.id,
                name: server.name.slice(0, 100),
                type: 'stdio',
                command: server.command,
                args: server.args || [],
                env: server.env || {},
            };
        }
        if (!['streamable-http', 'sse'].includes(server.type))
            throw new Error('Choose HTTP, SSE, or stdio');
        const url = connectorUrl(server.url);
        if (
            server.headers &&
            (typeof server.headers !== 'object' ||
                Array.isArray(server.headers) ||
                Object.values(server.headers).some(
                    (v) => typeof v !== 'string',
                ))
        )
            throw new Error('Headers must be strings');
        return {
            id: server.id,
            name: server.name.slice(0, 100),
            type: server.type,
            url: url.href,
            headers: server.headers || {},
        };
    });
}

export function serviceOrigin(value, development = false) {
    const url = new URL(value);
    if (
        url.username ||
        url.password ||
        url.pathname !== '/' ||
        url.search ||
        url.hash
    )
        throw new Error('Enter a service origin without a path');
    if (
        url.protocol !== 'https:' &&
        !(
            development &&
            url.protocol === 'http:' &&
            ['127.0.0.1', 'localhost'].includes(url.hostname)
        )
    )
        throw new Error('Use an HTTPS service address');
    return url.origin;
}

export function createLocalExecutor(
    input,
    { confirmCommand, evaluateCommand, desktop } = {},
) {
    const validated = validateServers(input);
    const servers = new Map(validated.map((s) => [s.id, s]));
    const sharedFolders = validated
        .filter((s) => s.type === 'files')
        .flatMap((s) => s.folders);
    const computer = desktop && createComputerSession(desktop);
    const clients = new Map();
    const shellExecutors = new Map();
    const transports = new Set();
    let stopped = false;
    function getShellExecutor(config) {
        if (!shellExecutors.has(config.id)) {
            shellExecutors.set(
                config.id,
                createLocalShellExecutor({
                    permissionMode: config.permissionMode,
                    workingDirectory: config.workingDirectory,
                    sharedFolders,
                    confirmCommand,
                    evaluateCommand,
                }),
            );
        }
        return shellExecutors.get(config.id);
    }
    async function connect(id) {
        const config = servers.get(id);
        if (!config || stopped) throw new Error('Local server is not enabled');
        if (!clients.has(id)) {
            const promise = (async () => {
                const client = new Client({
                    name: 'concierge-companion',
                    version: '0.1.0',
                });
                const localFetch = (url, options) => {
                    const target = new URL(url);
                    if (target.origin !== new URL(config.url).origin)
                        throw new Error(
                            'MCP server attempted to leave its configured origin',
                        );
                    return fetch(url, { ...options, redirect: 'error' });
                };
                const transport =
                    config.type === 'files'
                        ? new StdioClientTransport({
                              command: process.execPath,
                              args: [
                                  fileURLToPath(
                                      import.meta.resolve(
                                          '@modelcontextprotocol/server-filesystem/dist/index.js',
                                      ),
                                  ),
                                  ...config.folders,
                              ],
                              env: { ELECTRON_RUN_AS_NODE: '1' },
                              stderr: 'ignore',
                          })
                        : config.type === 'stdio'
                          ? new StdioClientTransport({
                                command: config.command,
                                args: config.args,
                                env: config.env,
                                stderr: 'ignore',
                            })
                          : config.type === 'sse'
                            ? new SSEClientTransport(new URL(config.url), {
                                  requestInit: { headers: config.headers },
                                  fetch: localFetch,
                              })
                            : new StreamableHTTPClientTransport(
                                  new URL(config.url),
                                  {
                                      requestInit: { headers: config.headers },
                                      fetch: localFetch,
                                  },
                              );
                transports.add(transport);
                const timeout = setTimeout(
                    () => transport.close().catch(() => {}),
                    15000,
                );
                try {
                    await client.connect(transport, { timeout: 15000 });
                    if (stopped) {
                        await transport.close();
                        throw new Error('Companion stopped');
                    }
                    return client;
                } catch (error) {
                    clients.delete(id);
                    transports.delete(transport);
                    await transport.close().catch(() => {});
                    throw error;
                } finally {
                    clearTimeout(timeout);
                }
            })();
            clients.set(id, promise);
        }
        return clients.get(id);
    }
    return {
        manifest: [...servers.values()].map((s) => ({
            id: s.id,
            name: s.name,
            type: s.type,
        })),
        async execute({ method, serverId, params, deadline, onApprovalPending }) {
            if (!['tools/list', 'tools/call'].includes(method))
                throw new Error('Unsupported local method');
            const remaining = Math.min(120000, Number(deadline) - Date.now());
            if (!Number.isFinite(remaining) || remaining <= 0)
                throw new Error('Local request expired');
            const config = servers.get(serverId);
            if (!config || stopped)
                throw new Error('Local server is not enabled');
            if (config.type === 'computer') {
                if (!computer)
                    throw new Error('Desktop control is unavailable.');
                if (method === 'tools/list') return { tools: [computerTool] };
                return computer.call(params, deadline);
            }
            if (config.type === 'shell') {
                const shell = getShellExecutor(config);
                if (method === 'tools/list') return shell.listTools();
                if (typeof params?.name !== 'string')
                    throw new Error('Tool name is required');
                return shell.callTool(params, { deadline, onApprovalPending });
            }
            const isReadOnlyFiles =
                config.type === 'files' && config.access === 'ro';
            if (
                isReadOnlyFiles &&
                method === 'tools/call' &&
                !READ_ONLY_FILE_TOOLS.has(params?.name)
            ) {
                throw new Error(
                    'This folder is shared read-only. Switch it to Can edit in Concierge Companion to modify files.',
                );
            }
            const client = await connect(serverId);
            const timeout = Math.min(remaining, Number(deadline) - Date.now());
            if (timeout <= 0) throw new Error('Local request expired');
            if (method === 'tools/list') {
                const listed = await client.listTools(params, { timeout });
                if (Array.isArray(listed?.tools)) {
                    const filtered = isReadOnlyFiles
                        ? listed.tools.filter((tool) =>
                              READ_ONLY_FILE_TOOLS.has(tool?.name),
                          )
                        : listed.tools;
                    return {
                        ...listed,
                        tools: compactDiscoveredTools(filtered, {
                            isFiles: config.type === 'files',
                        }),
                    };
                }
                return listed;
            }
            if (typeof params?.name !== 'string')
                throw new Error('Tool name is required');
            return client.callTool(params, undefined, { timeout });
        },
        stopComputer: () => computer?.stop(),
        clearSessionApprovals() {
            for (const shell of shellExecutors.values())
                shell.clearSessionApprovals();
        },
        sessionApprovalCount() {
            let count = 0;
            for (const shell of shellExecutors.values())
                count += shell.sessionApprovalCount();
            return count;
        },
        async close() {
            stopped = true;
            computer?.stop();
            await Promise.allSettled([
                ...[...transports].map((t) => t.close()),
                ...[...shellExecutors.values()].map((s) => s.close()),
            ]);
            clients.clear();
            shellExecutors.clear();
        },
    };
}

// Reconnect only the transport. A dispatched tool is never replayed.
export function startCompanion({
    relayUrl,
    token,
    servers,
    onStatus = () => {},
    confirmCommand,
    evaluateCommand,
    desktop,
}) {
    const defaultEvaluate = async (payload, signal) => {
        const response = await fetch(new URL('/v1/shell/evaluate', relayUrl), {
            method: 'POST',
            redirect: 'error',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
            },
            signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
            body: JSON.stringify(payload),
        });
        if (!response.ok) return { decision: 'ask', fallback: true };
        return response.json();
    };
    const executor = createLocalExecutor(servers, {
        confirmCommand,
        desktop,
        evaluateCommand: evaluateCommand || defaultEvaluate,
    });
    let stopped = false;
    let socket;
    let timer;
    let attempt = 0;
    const seen = new Set();
    const active = new Set();
    function connect() {
        if (stopped) return;
        onStatus('connecting');
        const url = new URL('/v1/connect', relayUrl);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(url, {
            headers: { Authorization: `Bearer ${token}` },
            maxPayload: 4 * 1024 * 1024,
            handshakeTimeout: 10000,
            followRedirects: false,
        });
        socket = ws;
        let watchdog;
        const receivedHeartbeat = () => {
            clearTimeout(watchdog);
            watchdog = setTimeout(() => ws.terminate(), 45000);
        };
        ws.on('ping', receivedHeartbeat);
        ws.on('open', () => {
            receivedHeartbeat();
            ws.send(
                JSON.stringify({ type: 'hello', servers: executor.manifest }),
            );
        });
        ws.on('message', async (raw) => {
            let message;
            try {
                message = JSON.parse(raw);
            } catch {
                ws.close(4002);
                return;
            }
            if (message.type === 'ready') {
                attempt = 0;
                onStatus('connected');
                return;
            }
            if (typeof message.id !== 'string' || seen.has(message.id)) return;
            seen.add(message.id);
            if (seen.size > 10000) seen.delete(seen.values().next().value);
            let result;
            let error;
            try {
                if (active.size >= 8) throw new Error('Computer is busy');
                active.add(message.id);
                result = await executor.execute({
                    ...message,
                    onApprovalPending(info) {
                        if (ws.readyState === WebSocket.OPEN) {
                            ws.send(
                                JSON.stringify({
                                    type: 'progress',
                                    id: message.id,
                                    status: 'awaiting_approval',
                                    userMessage: info.userMessage,
                                    command: info.command,
                                    cwd: info.cwd,
                                    reason: info.reason,
                                }),
                            );
                        }
                    },
                });
            } catch (e) {
                error = (typeof e === 'string' ? e : e?.message) || 'Local tool failed';
            } finally {
                active.delete(message.id);
            }
            if (ws.readyState === WebSocket.OPEN) {
                const payload = JSON.stringify({
                    id: message.id,
                    result,
                    error,
                });
                ws.send(
                    Buffer.byteLength(payload) <= 4 * 1024 * 1024
                        ? payload
                        : JSON.stringify({
                              id: message.id,
                              error: 'Tool result exceeds 4 MiB; save the output as a file instead',
                          }),
                );
            }
        });
        ws.on('error', () => {});
        ws.on('unexpected-response', (_req, response) => {
            response.resume();
            if ([401, 403].includes(response.statusCode)) {
                stopped = true;
                onStatus('unpaired');
                executor.close();
            }
            ws.terminate();
        });
        ws.on('close', (code) => {
            clearTimeout(watchdog);
            executor.stopComputer();
            if (code === 4000) {
                stopped = true;
                onStatus('paused');
                executor.close();
            }
            if (code === 4001) {
                stopped = true;
                onStatus('unpaired');
                executor.close();
            }
            if (stopped) return;
            onStatus('offline');
            timer = setTimeout(
                connect,
                Math.min(30000, 1000 * 2 ** Math.min(attempt++, 5)) +
                    Math.random() * 1000,
            );
        });
    }
    connect();
    return {
        stopComputer: executor.stopComputer,
        isBusy: () => active.size > 0,
        clearSessionApprovals: () => executor.clearSessionApprovals(),
        sessionApprovalCount: () => executor.sessionApprovalCount(),
        async stop() {
            stopped = true;
            clearTimeout(timer);
            socket?.terminate();
            await executor.close();
            onStatus('paused');
        },
    };
}
