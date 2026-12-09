import { sections } from '../../../../lib/assistantMemoryRecords.js';
import { assistantMemory, editorPatch, editorScope } from '../../../../lib/assistantMemory.js';

export default {
    inputParameters: {
        contextId: ``,
        aiMemory: ``,
        section: `memoryAll`,
        contextKey: ``,
        entityId: ``,
        expectedRevision: ``,
    },
    model: 'oai-gpt4o',
    isMutation: true, // Declaratively mark this as a Mutation
    requestLoggingDisabled: true,
    resolver: async (_parent, args, _contextValue, _info) => {
        const scope = await editorScope(args);
        const patch = editorPatch(args.section || 'memoryAll', args.aiMemory);
        await assistantMemory().update(
            scope,
            args.contextKey,
            (archive) => {
                if (
                    !args.expectedRevision &&
                    Object.entries(patch).some(([name, value]) => archive[name] && archive[name] !== value)
                ) {
                    throw new Error(
                        'Memory changed. Read with includeRevision before replacing existing content.'
                    );
                }
                return { ...archive, ...patch, memoryContext: '' };
            },
            args.expectedRevision,
            { invalidateLearners: [...sections, 'memoryLegacy'].every((name) => patch[name] === '') }
        );
        return args.aiMemory;
    },
};
