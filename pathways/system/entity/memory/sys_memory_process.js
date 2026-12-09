import { assistantMemory, editorScope } from '../../../../lib/assistantMemory.js';
import { sections } from '../../../../lib/assistantMemoryRecords.js';

// Previously this maintenance call could discard notes to meet a token limit.
export default {
    inputParameters: {
        contextId: '',
        contextKey: '',
        section: '',
        maxIterations: 5,
        aiName: 'Jarvis',
        chatHistory: [{ role: '', content: [] }],
    },
    model: 'cortex-default-small-fast',
    requestLoggingDisabled: true,
    resolver: async (_parent, args) => {
        if (!sections.includes(args.section)) throw new Error('Unknown memory section.');
        const { archive } = await assistantMemory().snapshot(await editorScope(args), args.contextKey);
        return { finalMemory: archive[args.section], iterations: 0, totalModifications: 0 };
    },
};
