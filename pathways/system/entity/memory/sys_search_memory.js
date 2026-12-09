import { assistantMemory, editorScope } from '../../../../lib/assistantMemory.js';
import { memoryQuery, memoryRows, searchNotes } from '../../../../lib/assistantMemoryRecords.js';

export async function recall(args) {
    const { archive, revision } = await assistantMemory().snapshot(args.contextId, args.contextKey);
    const query = args.detailedInstructions ?? memoryQuery(args.chatHistory);
    const offset = Number(args.offset || 0);
    if (args.id) {
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid memory offset.');
        const row = memoryRows(archive).find((item) => item.id === args.id);
        if (!row) return JSON.stringify({ revision, notes: [] });
        return JSON.stringify({
            revision,
            notes: [
                {
                    id: row.id,
                    section: row.section,
                    date: row.date,
                    content: row.content.slice(offset, offset + 1600),
                },
            ],
            nextOffset: offset + 1600 < row.content.length ? offset + 1600 : null,
        });
    }
    const notes = searchNotes(archive, query, args.section || 'memoryAll', args.order, offset);
    return JSON.stringify({ revision, notes, nextOffset: notes.length === 8 ? offset + 8 : null });
}

export default {
    inputParameters: {
        chatHistory: [{ role: '', content: [] }],
        aiName: 'Jarvis',
        contextId: '',
        section: 'memoryAll',
        updateContext: false,
        contextKey: '',
        order: 'relevance',
        offset: 0,
        id: '',
        entityId: '',
    },
    model: 'cortex-default-small-fast',
    requestLoggingDisabled: true,
    resolver: async (_parent, args) => recall({ ...args, contextId: await editorScope(args) }),
};
