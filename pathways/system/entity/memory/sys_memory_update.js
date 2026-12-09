import { assistantMemory, editorScope } from '../../../../lib/assistantMemory.js';
import { editNotes, memoryRows, sections } from '../../../../lib/assistantMemoryRecords.js';

export default {
    inputParameters: {
        contextId: '',
        contextKey: '',
        section: '',
        operations: '[]',
        aiName: 'Jarvis',
        chatHistory: [{ role: '', content: [] }],
    },
    model: 'cortex-default-small-fast',
    requestLoggingDisabled: true,
    resolver: async (_parent, args) => {
        if (!sections.includes(args.section)) throw new Error('Unknown memory section.');
        let operations;
        try {
            operations = JSON.parse(args.operations);
        } catch {
            throw new Error('Invalid memory operations.');
        }
        if (!Array.isArray(operations)) throw new Error('Invalid memory operations.');
        const scope = await editorScope(args);
        const store = assistantMemory();
        const { archive, revision } = await store.snapshot(scope, args.contextKey);
        const rows = memoryRows(archive, [args.section]);
        const items = operations.map((op) => {
            if (op.memoryOperation === 'add')
                return { section: args.section, content: op.memoryContent, priority: op.priority };
            const matches = rows.filter((row) => row.content === op.memoryContent);
            if (op.memoryOperation !== 'delete' || matches.length !== 1)
                throw new Error('A unique exact memory is required.');
            return { action: 'forget', id: matches[0].id };
        });
        if (!items.length) return archive[args.section];
        const next = editNotes(archive, items, new Date().toISOString());
        await store.update(scope, args.contextKey, () => ({ ...next, memoryContext: '' }), revision);
        return next[args.section];
    },
};
