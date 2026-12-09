import { createHash } from 'node:crypto';

const validName = name => typeof name === 'string' && /^[a-z][a-z0-9_]{0,127}$/i.test(name);
export const conversationToolKey = args => args?.contextId && args?.chatId && args?.entityId
    ? `cortex:conversation-tools:v1:${createHash('sha256').update(JSON.stringify([
        args.contextId, args.contextKey || '', args.entityId, args.chatId,
    ])).digest('hex')}` : null;

async function bounded(operation, fallback) {
    let timer;
    try {
        return await Promise.race([operation(), new Promise(resolve => {
            timer = setTimeout(() => resolve(fallback), 100); timer.unref?.();
        })]);
    } catch { return fallback; } finally { clearTimeout(timer); }
}

export async function readConversationTools(args, redis) {
    const key = conversationToolKey(args);
    if (!key || redis?.status !== 'ready') return [];
    const names = await bounded(() => redis.zrevrange(key, 0, 31), []);
    return Array.isArray(names) ? names.filter(validName).map(name => name.toLowerCase()) : [];
}

export async function rememberConversationTools(args, names, redis) {
    const key = conversationToolKey(args);
    const selected = [...new Set(names.filter(validName).map(name => name.toLowerCase()))].slice(0, 32);
    if (!key || !selected.length || redis?.status !== 'ready') return;
    await bounded(() => redis.multi()
        .zadd(key, ...selected.flatMap(name => [Date.now(), name]))
        .zremrangebyrank(key, 0, -33).expire(key, 86400).exec(), null);
}

// Persisted names are hints, never capabilities: callers intersect them with
// the current authorized catalog and always use current schema definitions.
export function sortToolDefinitions(tools) {
    return tools.sort((a, b) => String(a.function?.name || a.name).localeCompare(String(b.function?.name || b.name), 'en'));
}
