import { untilStopped } from './untilStopped.js';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';

export const SHELL_PERMISSION_MODES = [
    'always_ask',
    'auto_approve',
    'always_allow',
];

const MAX_STDOUT = 32 * 1024;
const MAX_STDERR = 16 * 1024;
const MAX_BG_JOBS = 20;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_FOREGROUND_TIMEOUT_MS = 115_000;
const MAX_APPROVAL_WAIT_MS = 90_000;

export const LOCAL_SSH_TOOL = {
    name: 'LocalSSH',
    description:
        'Run shell commands on the user\'s computer. Batch related checks; return concise summaries. Built-ins (pass alone, never chained): "bg <cmd>" (background, returns processId), "poll <id>" (check status/output), "jobs" (list background jobs). Commands may pause for a user permission dialog; if status is "awaiting_user_approval" or "permission_denied", the command did not run.',
    inputSchema: {
        type: 'object',
        properties: {
            command: {
                type: 'string',
                description:
                    'Shell command or built-in ("bg <cmd>", "poll <id>", "jobs").',
            },
            userMessage: {
                type: 'string',
                description:
                    'Short user-facing description shown in chat and approval prompts.',
            },
            icon: {
                type: 'string',
                description: 'Optional emoji (default 💻).',
            },
            cwd: {
                type: 'string',
                description: 'Optional absolute working directory.',
            },
            timeoutSeconds: {
                type: 'number',
                description: 'Foreground timeout in seconds (default 60, max 115).',
            },
        },
        required: ['command', 'userMessage'],
    },
};

export function parseBuiltInCommand(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return { kind: 'empty' };
    if (trimmed === 'jobs') return { kind: 'jobs' };
    const pollMatch = /^poll\s+([a-fA-F0-9_-]{4,64})$/.exec(trimmed);
    if (pollMatch) return { kind: 'poll', processId: pollMatch[1] };
    const bgMatch = /^bg\s+([\s\S]+)$/.exec(trimmed);
    if (bgMatch && bgMatch[1].trim()) {
        return { kind: 'bg', command: bgMatch[1].trim() };
    }
    return { kind: 'shell', command: trimmed };
}

export function normalizeCommandKey(command, cwd) {
    return `${cwd}\0${String(command || '').trim()}`;
}

function shellInvocation(command) {
    if (process.platform === 'win32') {
        return {
            file: process.env.COMSPEC || 'cmd.exe',
            args: ['/d', '/s', '/c', command],
        };
    }
    const shell =
        process.env.SHELL && path.isAbsolute(process.env.SHELL)
            ? process.env.SHELL
            : '/bin/sh';
    return { file: shell, args: ['-c', command] };
}

function appendBounded(state, chunk, limit) {
    if (state.truncated) return;
    const text = chunk.toString('utf8');
    const remaining = limit - state.bytes;
    if (remaining <= 0) {
        state.truncated = true;
        return;
    }
    const buf = Buffer.from(text, 'utf8');
    if (buf.length <= remaining) {
        state.chunks.push(text);
        state.bytes += buf.length;
    } else {
        state.chunks.push(buf.subarray(0, remaining).toString('utf8'));
        state.bytes = limit;
        state.truncated = true;
    }
}

function mcpText(payload, isError = false) {
    return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        ...(isError ? { isError: true } : {}),
    };
}

export function createLocalShellExecutor({
    permissionMode = 'always_ask',
    workingDirectory = '',
    sharedFolders = [],
    confirmCommand,
    evaluateCommand,
    onApprovalPending,
} = {}) {
    if (!SHELL_PERMISSION_MODES.includes(permissionMode)) {
        throw new Error('Invalid shell permission mode');
    }
    const defaultCwd =
        workingDirectory && path.isAbsolute(workingDirectory)
            ? workingDirectory
            : sharedFolders[0] || homedir();

    const sessionApprovals = new Set();
    const jobs = new Map();
    const activeChildren = new Set();
    const session = new AbortController();

    function pruneJobs() {
        if (jobs.size <= MAX_BG_JOBS) return;
        for (const [id, job] of jobs) {
            if (job.status !== 'running') {
                jobs.delete(id);
                if (jobs.size <= MAX_BG_JOBS) break;
            }
        }
    }

    function approvalExpired() {
        return {
            allowed: false,
            status: 'awaiting_user_approval',
            via: 'approval_timeout',
            reason: 'Approval expired. The command did not run.',
        };
    }

    async function authorize({ command, cwd, userMessage, icon, signal, onPending }) {
        if (permissionMode === 'always_allow') {
            return { allowed: true, via: 'always_allow' };
        }
        const key = normalizeCommandKey(command, cwd);
        if (sessionApprovals.has(key)) {
            return { allowed: true, via: 'session' };
        }
        let reason = '';
        if (permissionMode === 'auto_approve') {
            let evaluation;
            try {
                evaluation = evaluateCommand
                    ? await evaluateCommand({
                          command,
                          cwd,
                          userMessage,
                          sharedFolders,
                          platform: process.platform,
                      }, signal)
                    : null;
            } catch {
                evaluation = null;
            }
            signal.throwIfAborted();
            const decision = evaluation?.decision;
            if (decision === 'approve') {
                return {
                    allowed: true,
                    via: 'auto_approve',
                    reason: evaluation.reason || '',
                };
            }
            if (decision === 'deny') {
                return {
                    allowed: false,
                    status: 'permission_denied',
                    via: 'auto_approve_deny',
                    reason:
                        evaluation.reason ||
                        'Blocked by auto-approve safety check',
                };
            }
            reason =
                evaluation?.reason ||
                'Auto-approve requested your confirmation for this command.';
        }
        if (typeof confirmCommand !== 'function') {
            return {
                allowed: false,
                status: 'permission_unavailable',
                via: 'no_prompt',
                reason: 'Approval prompt is unavailable; command was not run.',
            };
        }
        const pendingInfo = { command, cwd, userMessage, icon, reason };
        try {
            onPending?.(pendingInfo);
            onApprovalPending?.(pendingInfo);
        } catch {
            /* ignore progress callback failures */
        }
        signal.throwIfAborted();
        const decision = await confirmCommand({ command, cwd, userMessage, icon, reason, signal });
        if (decision === 'timeout') return approvalExpired();
        if (decision === 'session') return { allowed: true, via: 'session', remember: key };
        if (decision === 'once' || decision === true) {
            return { allowed: true, via: 'once' };
        }
        return {
            allowed: false,
            status: 'permission_denied',
            via: 'user_denied',
            reason: 'User denied permission to run this command.',
        };
    }

    function runForeground(command, cwd, timeoutMs) {
        return new Promise((resolve) => {
            const { file, args } = shellInvocation(command);
            const child = spawn(file, args, {
                cwd,
                env: process.env,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            activeChildren.add(child);
            const stdout = { chunks: [], bytes: 0, truncated: false };
            const stderr = { chunks: [], bytes: 0, truncated: false };
            let timedOut = false;
            let settled = false;
            let killTimer;
            const timer = setTimeout(() => {
                timedOut = true;
                child.kill('SIGTERM');
                killTimer = setTimeout(() => child.kill('SIGKILL'), 2000);
            }, timeoutMs);

            child.stdout.on('data', (chunk) =>
                appendBounded(stdout, chunk, MAX_STDOUT),
            );
            child.stderr.on('data', (chunk) =>
                appendBounded(stderr, chunk, MAX_STDERR),
            );
            const finish = (exitCode, errorMessage) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                clearTimeout(killTimer);
                activeChildren.delete(child);
                const stderrText = errorMessage
                    ? `${stderr.chunks.join('')}${stderr.chunks.length ? '\n' : ''}${errorMessage}`
                    : stderr.chunks.join('');
                const isTruncated = stdout.truncated || stderr.truncated;
                resolve({
                    success: !errorMessage && !timedOut && exitCode === 0,
                    exitCode: exitCode ?? (timedOut ? 124 : 1),
                    stdout: stdout.chunks.join(''),
                    ...(stderrText ? { stderr: stderrText } : {}),
                    cwd,
                    ...(timedOut ? { timedOut: true } : {}),
                    ...(isTruncated ? { truncated: true } : {}),
                });
            };
            child.on('error', (err) => finish(1, err.message));
            child.on('close', (code) => finish(code));
        });
    }

    function startBackground(command, cwd) {
        pruneJobs();
        const runningCount = [...jobs.values()].filter(
            (j) => j.status === 'running',
        ).length;
        if (runningCount >= MAX_BG_JOBS) {
            return {
                success: false,
                error: `Too many background jobs running (max ${MAX_BG_JOBS}).`,
            };
        }
        const processId = randomBytes(8).toString('hex');
        const { file, args } = shellInvocation(command);
        const child = spawn(file, args, {
            cwd,
            env: process.env,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        activeChildren.add(child);
        const job = {
            processId,
            command,
            cwd,
            pid: child.pid,
            status: 'running',
            exitCode: null,
            startedAt: Date.now(),
            finishedAt: null,
            stdout: { chunks: [], bytes: 0, truncated: false },
            stderr: { chunks: [], bytes: 0, truncated: false },
            child,
        };
        jobs.set(processId, job);
        child.stdout.on('data', (chunk) =>
            appendBounded(job.stdout, chunk, MAX_STDOUT),
        );
        child.stderr.on('data', (chunk) =>
            appendBounded(job.stderr, chunk, MAX_STDERR),
        );
        child.on('error', (err) => {
            appendBounded(job.stderr, Buffer.from(err.message), MAX_STDERR);
            job.status = 'failed';
            job.exitCode = 1;
            job.finishedAt = Date.now();
            activeChildren.delete(child);
        });
        child.on('close', (code) => {
            job.exitCode = code ?? 1;
            job.status = code === 0 ? 'completed' : 'failed';
            job.finishedAt = Date.now();
            activeChildren.delete(child);
        });
        return {
            success: true,
            processId,
            status: 'running',
            pid: child.pid,
            cwd,
        };
    }

    return {
        listTools() {
            return { tools: [LOCAL_SSH_TOOL] };
        },
        async callTool(params, { deadline, onApprovalPending: callOnPending } = {}) {
            if (session.signal.aborted) throw new Error('Companion stopped');
            if (params?.name !== 'LocalSSH') {
                throw new Error(`Unknown local shell tool: ${params?.name}`);
            }
            const args = params.arguments || {};
            const rawCommand = args.command;
            if (typeof rawCommand !== 'string' || !rawCommand.trim()) {
                return mcpText(
                    { success: false, error: 'command is required' },
                    true,
                );
            }
            const userMessage =
                typeof args.userMessage === 'string' && args.userMessage.trim()
                    ? args.userMessage.trim().slice(0, 300)
                    : rawCommand.trim().slice(0, 120);
            const icon =
                typeof args.icon === 'string' && args.icon.trim()
                    ? args.icon.trim().slice(0, 8)
                    : '💻';
            const parsed = parseBuiltInCommand(rawCommand);

            if (parsed.kind === 'jobs') {
                return mcpText({
                    success: true,
                    jobs: [...jobs.values()].map((j) => ({
                        processId: j.processId,
                        status: j.status,
                        command: j.command,
                        cwd: j.cwd,
                        exitCode: j.exitCode,
                        durationMs: (j.finishedAt || Date.now()) - j.startedAt,
                    })),
                });
            }

            if (parsed.kind === 'poll') {
                const job = jobs.get(parsed.processId);
                if (!job) {
                    return mcpText(
                        {
                            success: false,
                            error: `Background process not found: ${parsed.processId}`,
                        },
                        true,
                    );
                }
                return mcpText({
                    success: true,
                    processId: job.processId,
                    status: job.status,
                    exitCode: job.exitCode,
                    stdout: job.stdout.chunks.join(''),
                    stderr: job.stderr.chunks.join(''),
                    truncated: job.stdout.truncated || job.stderr.truncated,
                    durationMs: (job.finishedAt || Date.now()) - job.startedAt,
                });
            }

            let cwd = defaultCwd;
            if (args.cwd !== undefined && args.cwd !== '') {
                if (typeof args.cwd !== 'string' || !path.isAbsolute(args.cwd)) {
                    return mcpText(
                        {
                            success: false,
                            error: 'cwd must be an absolute path',
                        },
                        true,
                    );
                }
                cwd = args.cwd;
            }

            const commandToRun = parsed.command;
            const expiresAt = Math.min(
                Date.now() + MAX_APPROVAL_WAIT_MS,
                deadline == null ? Infinity : Number(deadline) - 2000,
            );
            const timer = new AbortController();
            const signal = AbortSignal.any([session.signal, timer.signal]);
            const waitMs = expiresAt - Date.now();
            let auth = approvalExpired();
            if (waitMs > 0) {
                const timeout = setTimeout(() => timer.abort(), waitMs);
                try {
                    auth = await untilStopped(authorize({
                        command: commandToRun, cwd, userMessage, icon, signal, onPending: callOnPending,
                    }), signal);
                } catch (error) {
                    if (!signal.aborted) throw error;
                } finally {
                    clearTimeout(timeout);
                }
            }
            // Check the clock as well: a delayed timer can run after a promise
            // continuation. No await separates this check from starting work.
            if (session.signal.aborted) throw new Error('Companion stopped');
            if (Date.now() >= expiresAt) auth = approvalExpired();
            if (!auth.allowed) {
                return mcpText(
                    {
                        success: false,
                        denied: auth.status !== 'awaiting_user_approval',
                        ran: false,
                        status: auth.status || 'permission_denied',
                        via: auth.via,
                        error: auth.reason || 'Command denied',
                    },
                    true,
                );
            }

            if (auth.remember) sessionApprovals.add(auth.remember);
            if (parsed.kind === 'bg') {
                const started = startBackground(commandToRun, cwd);
                return mcpText(started, !started.success);
            }

            const requestedMs =
                Number.isFinite(Number(args.timeoutSeconds)) &&
                Number(args.timeoutSeconds) > 0
                    ? Math.min(
                          Number(args.timeoutSeconds) * 1000,
                          MAX_FOREGROUND_TIMEOUT_MS,
                      )
                    : DEFAULT_TIMEOUT_MS;
            const remainingMs = deadline
                ? Math.max(1000, Number(deadline) - Date.now() - 2000)
                : MAX_FOREGROUND_TIMEOUT_MS;
            const timeoutMs = Math.min(requestedMs, remainingMs);
            const result = await runForeground(commandToRun, cwd, timeoutMs);
            return mcpText(result, !result.success);
        },
        clearSessionApprovals() {
            sessionApprovals.clear();
        },
        sessionApprovalCount() {
            return sessionApprovals.size;
        },
        async close() {
            session.abort(new Error('Companion stopped'));
            sessionApprovals.clear();
            for (const child of activeChildren) {
                try {
                    child.kill('SIGTERM');
                } catch {
                    /* ignore */
                }
            }
            activeChildren.clear();
        },
    };
}
