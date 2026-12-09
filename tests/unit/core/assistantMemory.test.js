import test from 'ava';
import Keyv from 'keyv';
import { randomBytes } from 'node:crypto';
import { AssistantMemoryStorage } from '../../../lib/assistantMemoryStorage.js';
import { editNotes, memoryQuery, memoryRows, searchNotes } from '../../../lib/assistantMemoryRecords.js';
import { assistantMemory, editorPatch, withMemoryToolScope } from '../../../lib/assistantMemory.js';
import storeTool from '../../../pathways/system/entity/tools/sys_tool_store_memory.js';
import recallTool from '../../../pathways/system/entity/tools/sys_tool_remember.js';
import read from '../../../pathways/system/entity/memory/sys_read_memory.js';
import save from '../../../pathways/system/entity/memory/sys_save_memory.js';
import { withStorageGrant } from '../../../helper-apps/cortex-file-handler/src/security/storageGrant.js';

const now = '2026-11-20T12:00:00.000Z';
const key = randomBytes(32).toString('hex');
const invoke = (tool, args) => tool.executePathway({ args, resolver: {} }).then(JSON.parse);
function fixture() {
    return new AssistantMemoryStorage(new Keyv(), randomBytes(32).toString('hex'), { allowVolatile: true });
}

test('normal editor, explicit tool, recall, correction, forget and stale editor share one authority', async (t) => {
    const args = { contextId: 'workflow', contextKey: key };
    const edit = await read.resolver(null, { ...args, includeRevision: true });
    const old = JSON.parse(edit).memoryRevision;
    const receipt = await invoke(storeTool, {
        ...args,
        memories: [{ content: 'Use Canvas for long stories.', section: 'memoryDirectives' }],
        _parentToolCallId: 'remember',
    });
    t.true(receipt.success);
    t.false(JSON.stringify(receipt).includes('Canvas'));
    const view = await assistantMemory().preload(args.contextId, key);
    t.true(view.sections[1].includes('Canvas'));
    const result = await invoke(recallTool, { ...args, detailedInstructions: 'Canvas' });
    t.is(result.notes.length, 1);
    await t.throwsAsync(save.resolver(null, { ...args, aiMemory: '', expectedRevision: old }));
    await t.throwsAsync(save.resolver(null, { ...args, aiMemory: '' }));
    await invoke(storeTool, {
        ...args,
        memories: [{ action: 'replace', id: result.notes[0].id, content: 'Use text for long stories.' }],
        expectedRevision: result.revision,
    });
    const changed = await invoke(recallTool, { ...args, detailedInstructions: 'stories' });
    t.is(changed.notes[0].content, 'Use text for long stories.');
    await invoke(storeTool, {
        ...args,
        memories: [{ action: 'forget', id: changed.notes[0].id }],
        expectedRevision: changed.revision,
    });
    await invoke(storeTool, {
        ...args,
        memories: [{ content: 'Use Canvas for long stories.', section: 'memoryDirectives' }],
        _parentToolCallId: 'remember',
    });
    t.deepEqual((await invoke(recallTool, { ...args, detailedInstructions: 'Canvas stories' })).notes, []);
    await t.throwsAsync(
        invoke(storeTool, {
            ...args,
            memories: [{ content: 'stale auto-learn' }],
            _assistantMemoryEpoch: view.epoch,
        })
    );
});

test('archived free text with a section-like prefix is searched and returned verbatim', (t) => {
    const line = '3|Hinoki-74|   مقتطف قديم   ';
    const archive = { memoryLegacy: line };
    const notes = searchNotes(archive, 'Hinoki');
    t.is(notes.length, 1);
    t.is(notes[0].content, line);
    t.is(notes[0].date, '');
});

test('contextual recall, English/Arabic normalization, scoped results, abstention and paging', async (t) => {
    const api = fixture();
    const notes = [
        '1|' + now + '|Reader prefers short headlines',
        '3|' + now + '|تحب المحررة القَهْوَة صباحًا',
        '3|' + now + '|For Project Starling, use blue filing labels',
        'broken-format line with pipes | stays here',
    ];
    await api.update('u', key, (a) => ({
        ...a,
        memoryUser: notes.join('\n'),
        memoryLegacy: 'Caracas handoff',
        memoryTopics: '3|2020-01-01T00:00:00Z|Earliest editorial decision',
    }));
    const { archive } = await api.snapshot('u', key);
    t.is(searchNotes(archive, 'قهوة')[0].content, 'تحب المحررة القَهْوَة صباحًا');
    t.is(searchNotes(archive, 'Caracas')[0].section, 'memoryLegacy');
    t.deepEqual(searchNotes(archive, 'Zimmermann'), []);
    t.deepEqual(searchNotes(archive, 'Starling', 'memorySelf'), []);
    t.true((await api.preload('u', key, 'Starling')).sections[4].includes('blue filing'));
    t.true((await api.preload('u', key, 'مشروع')).sections[4].includes('blue filing'));
    t.false((await api.preload('other', key, 'Starling')).sections.join('').includes('blue filing'));
    const large = '3|' + now + '|' + 'graphemeΩ'.repeat(560);
    const args = { contextId: 'pagination', contextKey: key };
    await assistantMemory().update(args.contextId, key, (a) => ({
        ...a,
        memoryUser: large + '\n' + Array.from({ length: 18 }, (_, i) => '3|' + now + '|desk ' + i).join('\n'),
    }));
    const found = await invoke(recallTool, { ...args, detailedInstructions: '', order: 'latest' });
    const page2 = await invoke(recallTool, {
        ...args,
        detailedInstructions: '',
        order: 'latest',
        offset: found.nextOffset,
    });
    t.false(page2.notes.some((x) => found.notes.some((y) => x.id === y.id)));
    const long = found.notes.find((x) => x.truncated);
    let source = '',
        offset = 0;
    do {
        const page = await invoke(recallTool, { ...args, id: long.id, offset });
        source += page.notes[0].content;
        offset = page.nextOffset;
    } while (offset !== null);
    t.is(source, 'graphemeΩ'.repeat(560));
});

test('1,000 deterministic legacy append/edit fixtures preserve every unrelated UTF-8 byte', (t) => {
    let seed = 4721;
    const sample = (n) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed % n;
    };
    const atoms = [' ', '\t', '\r', '\n', '|', 'é', 'e\u0301', '\0', 'ق', '🦤', '1|bad|', 'duplicate', ''];
    for (let i = 0; i < 1000; i++) {
        const raw = Array.from({ length: 1 + sample(50) }, () => atoms[sample(atoms.length)]).join('');
        const archive = {
            memorySelf: raw,
            memoryUser: raw,
            memoryTopics: raw,
            memoryDirectives: raw,
            memoryLegacy: raw,
        };
        const next = editNotes(archive, [{ content: 'New sentinel ' + i }], now);
        t.is(next.memoryUser, raw + (raw ? '\n' : '') + '3|' + now + '|New sentinel ' + i);
        for (const field of ['memorySelf', 'memoryDirectives', 'memoryTopics', 'memoryLegacy'])
            t.is(next[field], raw);
    }
});

test('duplicate physical records can be individually corrected with a revision guard', async (t) => {
    const api = fixture();
    const raw = '3|' + now + '|same';
    await api.update('dup', key, (a) => ({ ...a, memoryUser: [raw, '', raw, '  '].join('\n') }));
    const { archive, revision } = await api.snapshot('dup', key);
    const rows = memoryRows(archive);
    t.not(rows[0].id, rows[1].id);
    await api.update('dup', key, (a) => editNotes(a, [{ action: 'forget', id: rows[0].id }], now), revision);
    t.is((await api.snapshot('dup', key)).archive.memoryUser, '\n' + raw + '\n  ');
    await t.throwsAsync(
        api.update('dup', key, (a) => editNotes(a, [{ action: 'forget', id: rows[0].id }], now), revision)
    );
});

test('learning and read switches and signed editor ownership are enforced by the entry points', async (t) => {
    const args = { contextId: 'private', contextKey: key, memories: [{ content: 'private' }] };
    t.truthy((await invoke(storeTool, { ...args, memoryLearning: false })).error);
    t.truthy((await invoke(storeTool, { ...args, assistantMemoryEnabled: false })).error);
    await t.throwsAsync(invoke(recallTool, { ...args, assistantMemoryEnabled: false }));
    await t.throwsAsync(
        withStorageGrant({ claims: { sub: 'different-user' } }, () => read.resolver(null, args))
    );
    await t.throwsAsync(
        withStorageGrant({ claims: { sub: 'different-user' } }, () =>
            save.resolver(null, { ...args, aiMemory: '' })
        )
    );
    t.deepEqual(editorPatch('memoryAll', 'plain old text'), { memoryUser: 'plain old text' });
    for (const bad of ['{}', 'null', '[]', '{"memoryUser":{}}'])
        t.throws(() => editorPatch('memoryAll', bad));
});

test('generic saved context merges under CAS, preserves legacy notes and rejects stale overwrites', async (t) => {
    const db = fixture();
    await db.update('ctx', key, (a) => ({ ...a, memoryLegacy: 'legacy' }));
    await Promise.all([
        db.saveContext('ctx', key, { one: 'one' }, {}),
        db.saveContext('ctx', key, { two: 'two' }, {}),
    ]);
    t.deepEqual((await db.snapshot('ctx', key)).saved, { memoryContext: 'legacy', one: 'one', two: 'two' });
    await t.throwsAsync(db.saveContext('ctx', key, { one: 'stale' }, {}));
    await t.throwsAsync(db.saveContext('ctx', key, { memoryContext: '' }, { memoryContext: 'legacy' }));
    t.is((await db.snapshot('ctx', key)).archive.memoryLegacy, 'legacy');
});

test('all priority-one standing instructions are delivered whole and preserved after other edits', async (t) => {
    const db = fixture();
    const long = 'Always preserve the following. '.repeat(200) + 'End of instruction.';
    await db.update('standing', key, (a) => ({
        ...a,
        memoryDirectives: '1|' + now + '|' + long + '\n1|earlier|Second full instruction.',
    }));
    t.is((await db.preload('standing', key)).sections[1], long + '\nSecond full instruction.');
    const empty = await db.preload('new', key);
    t.true(empty.sections[0].includes('Archipelago Cortex'));
    t.is((await db.snapshot('new', key)).archive.memorySelf, '');
});
test('signed tool calls require runtime authority and note references carry the exact searched revision', async (t) => {
    const args = { contextId: 'signed', contextKey: key, assistantMemoryEnabled: true, memoryLearning: true };
    const resolver = {};
    await withStorageGrant({ claims: { sub: 'signed' } }, async () => {
        await t.throwsAsync(invoke(storeTool, { ...args, memories: [{ content: 'late' }] }));
        await t.throwsAsync(invoke(recallTool, args));
        const run = (action) => withMemoryToolScope(args, resolver, action);
        await run(() => invoke(storeTool, { ...args, memories: [{ content: 'fixture' }] }));
        const page = await run(() => invoke(recallTool, { ...args, detailedInstructions: 'fixture' }));
        t.is(page.notes[0].id, 'note1');
        await run(() =>
            invoke(storeTool, {
                ...args,
                memories: [{ action: 'replace', id: 'note1', content: 'corrected' }],
            })
        );
        await t.throwsAsync(
            run(() => invoke(storeTool, { ...args, memories: [{ action: 'forget', id: 'note1' }] }))
        );
        await t.throwsAsync(run(() => invoke(recallTool, { ...args, contextId: 'someone-else' })));
    });
});

test('GraphQL text and native message parts select the same notes without using attachment content', (t) => {
    const parts = [
        { type: 'text', text: 'annual deadline' },
        { type: 'image_url', image_url: 'private' },
    ];
    const query = (content) =>
        memoryQuery([
            { role: 'user', content },
            { role: 'assistant', content: 'not a search' },
        ]);
    t.is(query(parts), 'annual deadline');
    t.is(query(parts.map((x) => JSON.stringify(x))), 'annual deadline');
    t.is(query('annual deadline'), 'annual deadline');
    t.is(query(['a'.repeat(2400)]).length, 2000);
});
test('a volatile development adapter cannot acknowledge durable memories', async (t) => {
    const db = new AssistantMemoryStorage(new Keyv(), key);
    await t.throwsAsync(db.update('no-persistence', key, (a) => ({ ...a, memoryUser: 'supposedly saved' })));
    t.is((await db.snapshot('no-persistence', key)).archive.memoryUser, '');
});

test('clearing a still-empty archive cancels an stale StoreMemory call', async (t) => {
    const contextId = 'empty-clear';
    const epoch = (await assistantMemory().preload(contextId, key)).epoch;
    const { revision } = await assistantMemory().snapshot(contextId, key);
    await save.resolver(null, { contextId, contextKey: key, expectedRevision: revision, aiMemory: '' });
    await t.throwsAsync(
        invoke(storeTool, {
            contextId, contextKey: key, _assistantMemoryEpoch: epoch,
            action: 'add', content: 'Our office meets monthly.',
        })
    );
});

test('multiple StoreMemory edits from one SearchMemory succeed in sequence and parallel while external writes still fail CAS', async (t) => {
    const contextId = 'multi-edit-turn';
    const args = { contextId, contextKey: key, assistantMemoryEnabled: true, memoryLearning: true };
    const resolver = { assistantMemoryEpoch: (await assistantMemory().preload(contextId, key)).epoch };
    await withStorageGrant({ claims: { sub: contextId } }, async () => {
        const run = (action) => withMemoryToolScope(args, resolver, action);
        await run(() =>
            invoke(storeTool, {
                ...args,
                memories: [
                    { action: 'add', section: 'memoryDirectives', priority: '1', content: 'Legacy delegation rule alpha' },
                    { action: 'add', section: 'memoryDirectives', priority: '1', content: 'Legacy delegation rule beta' },
                    { action: 'add', section: 'memoryDirectives', priority: '1', content: 'Legacy delegation rule gamma' },
                    { action: 'add', section: 'memoryDirectives', priority: '1', content: 'Legacy delegation rule delta' },
                ],
            })
        );
        const page = await run(() =>
            invoke(recallTool, { ...args, detailedInstructions: 'Legacy delegation rule' })
        );
        t.is(page.notes.length, 4);
        const [first, second, third, fourth] = page.notes;

        // Sequential replace + forget from the same SearchMemory snapshot succeed.
        await run(() =>
            invoke(storeTool, {
                ...args,
                action: 'replace',
                id: first.id,
                content: 'Only consult specialists when explicitly asked',
            })
        );
        await run(() =>
            invoke(storeTool, {
                ...args,
                action: 'forget',
                id: second.id,
            })
        );
        // Reusing a handle that was already replaced is still rejected.
        await t.throwsAsync(
            run(() => invoke(storeTool, { ...args, action: 'forget', id: first.id })),
            { message: /Search again/ }
        );
        // Parallel forget + add in the same turn serialize cleanly without false revision collisions.
        await Promise.all([
            run(() => invoke(storeTool, { ...args, action: 'forget', id: third.id })),
            run(() =>
                invoke(storeTool, {
                    ...args,
                    action: 'add',
                    section: 'memoryDirectives',
                    priority: '1',
                    content: 'Keep ordinary chats direct',
                })
            ),
        ]);

        // External write outside this turn still invalidates remaining handles via CAS.
        await assistantMemory().update(contextId, key, (a) => ({
            ...a,
            memoryUser: (a.memoryUser ? a.memoryUser + '\n' : '') + '2|external|Concurrent external edit',
        }));
        await t.throwsAsync(
            run(() => invoke(storeTool, { ...args, action: 'forget', id: fourth.id })),
            { message: /Memory changed\. Reload before saving\./ }
        );

        const finalArchive = (await assistantMemory().snapshot(contextId, key)).archive;
        t.true(finalArchive.memoryDirectives.includes('Only consult specialists when explicitly asked'));
        t.true(finalArchive.memoryDirectives.includes('Keep ordinary chats direct'));
        t.false(finalArchive.memoryDirectives.includes('Legacy delegation rule beta'));
        t.false(finalArchive.memoryDirectives.includes('Legacy delegation rule gamma'));
        t.true(finalArchive.memoryDirectives.includes('Legacy delegation rule delta'));
    });
});
