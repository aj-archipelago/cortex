import { memoryArgs } from '../../../../lib/entityPreferences.js';
// sys_tool_store_memory.js
// Entity tool that allows the agent to store information to memory
import {
    advanceMemoryToolScope,
    assistantMemory,
    checkMemoryToolScope,
    getMemoryToolEpoch,
    resolveMemoryReference,
    serializeMemoryWrite,
} from '../../../../lib/assistantMemory.js';
import { editNotes } from '../../../../lib/assistantMemoryRecords.js';

export default {
    prompt: [],
    model: 'oai-gpt41-mini',

    toolDefinition: [
        {
            type: 'function',
            icon: '💾',
            function: {
                name: 'StoreMemory',
                description:
                    'Save durable facts and recurring preferences even when mentioned in passing. Respect requests to keep information out of memory in any language. Replace or forget a searched note by ID.',
                parameters: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['add', 'replace', 'forget'],
                            description:
                                'Use replace for corrections and forget for deletion. Add creates a separate note.',
                        },
                        id: {
                            type: 'string',
                            description: 'Required for replace or forget. Use the note ID from SearchMemory.',
                        },
                        content: {
                            type: 'string',
                            description:
                                'Full new note for add or replace. Copy identifiers exactly. Omit for forget.',
                        },
                        section: {
                            type: 'string',
                            enum: ['memoryUser', 'memorySelf', 'memoryDirectives', 'memoryTopics'],
                            description:
                                'New notes default to memoryUser; standing instructions belong in memoryDirectives.',
                        },
                        priority: { type: 'string', enum: ['1', '2', '3'] },
                        userMessage: {
                            type: 'string',
                            description:
                                "A user-friendly message that describes what you're doing with this tool",
                        },
                    },
                    required: ['action'],
                },
            },
        },
    ],

    requestLoggingDisabled: true,
    executePathway: async ({ args, resolver }) => {
        checkMemoryToolScope(args, true);
        if (args.assistantMemoryEnabled === false || args.memoryLearning === false) {
            return JSON.stringify({ error: 'Memory learning is disabled for this entity.' });
        }
        const { contextId, contextKey } = memoryArgs(args);
        // The old public tool accepted batches. Keep those callers working;
        // the model-facing contract gives each call one explicit operation.
        const requested = args.memories ?? [args];
        if (!Array.isArray(requested) || !requested.length || (!args.memories && !args.action)) {
            throw new Error('Choose add, replace or forget.');
        }
        const items = await serializeMemoryWrite(async () => {
            let revision = args.expectedRevision;
            const resolved = requested.map(({ action = 'add', id, content, section, priority }) => {
                const item = { action, id, content, section, priority };
                if (action === 'add') {
                    if (id) throw new Error('Use replace to edit an existing note or forget to remove it.');
                    return item;
                }
                const ref = resolveMemoryReference(item.id);
                if (!ref) return item;
                if (revision && revision !== ref.revision)
                    throw new Error('Memory changed. Search again before editing.');
                revision = ref.revision;
                return { ...item, id: ref.id };
            });
            if (resolved.some((item) => item.action && item.action !== 'add') && !revision) {
                throw new Error('Search memory before replacing or forgetting a note.');
            }
            const timestamp = new Date().toISOString();
            const committed = await assistantMemory().update(
                contextId,
                contextKey,
                (archive) => {
                    const next = editNotes(archive, resolved, timestamp);
                    if (resolved.some((item) => item.action === 'replace' || item.action === 'forget'))
                        next.memoryContext = '';
                    return next;
                },
                revision,
                {
                    operationId:
                        args._parentToolCallId &&
                        JSON.stringify([args._toolRequestId, args._parentToolCallId, resolved]),
                    epoch: getMemoryToolEpoch(args),
                }
            );
            advanceMemoryToolScope(
                revision,
                committed,
                resolved.filter((item) => item.action !== 'add').map((item) => item.id)
            );
            return resolved;
        });
        resolver.tool = JSON.stringify({ toolUsed: 'memory', action: 'store', count: items.length });
        return JSON.stringify({
            success: true,
            actions: items.map((item) => item.action),
            count: items.length,
        });
    },
};
