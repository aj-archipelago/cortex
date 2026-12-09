import {
    checkMemoryToolScope,
    referenceMemoryNotes,
    resolveMemoryReference,
} from '../../../../lib/assistantMemory.js';
import { memoryArgs } from '../../../../lib/entityPreferences.js';
// sys_tool_remember.js
// Entity tool that looks for relevant information in the entity's memory
import { recall } from '../memory/sys_search_memory.js';

export default {
    prompt: [],
    model: 'oai-gpt41-mini',

    toolDefinition: [
        {
            type: 'function',
            icon: '🧩',
            function: {
                name: 'SearchMemory',
                description:
                    'Find original notes. Use distinctive terms in the language of the note, or browse recent notes with an empty query. Search before correcting or forgetting. When answering with an identifier, paste the matching copyAsMarkdown value directly into your reply, including its backticks.',
                parameters: {
                    type: 'object',
                    properties: {
                        detailedInstructions: {
                            type: 'string',
                            description:
                                'Names or keywords. Supply an empty string to browse with order latest or oldest.',
                        },
                        id: {
                            type: 'string',
                            description: 'Read a specific note, including the remainder of a truncated note.',
                        },
                        offset: { type: 'integer', description: 'nextOffset from an earlier page.' },
                        order: {
                            type: 'string',
                            enum: ['relevance', 'latest', 'oldest'],
                            description:
                                'Use latest or oldest with empty search text for chronological browsing.',
                        },
                        userMessage: {
                            type: 'string',
                            description:
                                "A user-friendly message that describes what you're doing with this tool",
                        },
                    },
                    required: ['detailedInstructions', 'userMessage'],
                },
            },
        },
    ],

    requestLoggingDisabled: true,
    executePathway: async ({ args, resolver }) => {
        checkMemoryToolScope(args);
        if (args.assistantMemoryEnabled === false) throw new Error('Memory is disabled for this entity.');
        resolver.tool = JSON.stringify({ toolUsed: 'memory' });
        const reference = resolveMemoryReference(args.id);
        return referenceMemoryNotes(await recall({ ...memoryArgs(args), id: reference?.id ?? args.id }));
    },
};
