export const RUNTIME_METADATA_PREFIX = '[Runtime metadata]';

export function hasAssistantMemory(resolver) {
    return resolver?.pathway?.name === 'sys_entity_agent' ||
        Boolean(resolver?.memorySelf || resolver?.memoryDirectives || resolver?.memoryUser || resolver?.memoryTopics || resolver?.memoryContext);
}

export function buildAgentPromptMessages(instructions, memory = '', modelType = '') {
    // Some OpenAI-compatible chat templates consume only the first system
    // message (including GPT-OSS Harmony). Keep the provider-cache breakpoints
    // for models that represent multiple system blocks.
    const singleSystem = ['OPENAI-CHAT', 'OPENAI-VISION', 'OLLAMA-CHAT'].includes(modelType);
    return [
        { role: 'system', content: `${instructions}{{renderTemplate AI_TOOLS}}\n\n{{renderTemplate AI_SEARCH_RULES}}\n\n{{renderTemplate AI_SEARCH_SYNTAX}}\n\n{{renderTemplate AI_GROUNDING_INSTRUCTIONS}}\n\nGround temporal references in the supplied runtime metadata. Today and yesterday refer to the user's time zone. Search for current information when needed. Respond to the user's request in the conversation; runtime metadata supplies context.${singleSystem && memory ? `\n\n${memory}` : ''}` },
        ...(memory && !singleSystem ? [{ role: 'system', content: memory }] : []),
        '{{chatHistory}}',
        { role: 'user', content: `${RUNTIME_METADATA_PREFIX}\nServer time (UTC): {{now}}.{{#if userInfo}}\nUser time and profile information: {{{userInfo}}}{{/if}}` },
    ];
}

// Cache annotations are added after provider conversion and never mutate history.
export function cacheClaudeAgentPrompt(body, sourceMessages) {
    const text = content => Array.isArray(content)
        ? content.filter(part => part?.type === 'text').map(part => part.text).join('\n')
        : content;
    const system = sourceMessages.filter(message => message.role === 'system')
        .map(message => text(message.content)).filter(Boolean)
        .map(value => ({ type: 'text', text: value }));
    // The first block is stable instructions; the final block includes the
    // run-scoped memory snapshot. Keep both breakpoints for cross-run reuse.
    if (system.length) {
        system[0].cache_control = { type: 'ephemeral' };
        // Stable memory follows the instructions. Later system messages can
        // contain fresh task/page context; keep a breakpoint before those too.
        if (system.length > 2) system[1].cache_control = { type: 'ephemeral' };
        system[system.length - 1].cache_control = { type: 'ephemeral' };
    }
    const lastSourceText = text(sourceMessages.at(-1)?.content);
    const runtimeText = typeof lastSourceText === 'string' && lastSourceText.startsWith(RUNTIME_METADATA_PREFIX)
        ? lastSourceText : null;
    const messages = body.messages.map(message => ({
        ...message, content: message.content.flatMap(part => {
            // Conversion merges consecutive user texts. Restore the boundary
            // before the trusted runtime note without changing either text.
            if (runtimeText && part.type === 'text' && part.text?.endsWith(runtimeText) && part.text.length > runtimeText.length) {
                return [{ ...part, text: part.text.slice(0, -runtimeText.length) }, { type: 'text', text: runtimeText }];
            }
            return [{ ...part }];
        }),
    }));
    // Stop before the changing timestamp so small prompts and warm histories
    // can hit an existing cache even when the new turn has a new clock value.
    const eligible = messages.flatMap(message => message.content).findLast(part =>
        part.type !== 'thinking' && part.type !== 'redacted_thinking'
        && !(part.type === 'text' && part.text?.startsWith(RUNTIME_METADATA_PREFIX)));

    if (eligible) eligible.cache_control = { type: 'ephemeral' };
    return { ...body, ...(system.length ? { system } : {}), messages };
}

// Scoped to one resolver, never shared across users or root runs. Failed loads
// are retried; changing identity/key/memory mode cannot reuse an old snapshot.
export class AgentMemorySnapshot {
    async get(identity, load) {
        if (!this.identity || identity.some((value, i) => value !== this.identity[i])) {
            this.identity = identity;
            this.pending = null;
        }
        if (!this.pending) {
            const pending = Promise.resolve().then(load).then(value => {
                if (value?.cacheable === false && this.pending === pending) this.pending = null;
                return value;
            });
            this.pending = pending;
            pending.catch(() => { if (this.pending === pending) this.pending = null; });
        }
        return this.pending;
    }
    invalidate() { this.pending = null; }
}

// Usage normalization splits prompt tokens into disjoint billing buckets.
export function promptOccupancyTokens(usage) {
    if (!Number.isFinite(usage?.input_tokens)) return null;
    return usage.input_tokens + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
}
