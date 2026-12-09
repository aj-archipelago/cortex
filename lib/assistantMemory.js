import { AsyncLocalStorage } from 'node:async_hooks';
import { config } from '../config.js';
import { keyValueStorageClient } from './keyValueStorageClient.js';
import { AssistantMemoryStorage } from './assistantMemoryStorage.js';
import { entityMemoryContextId } from './entityPreferences.js';
import { getStorageGrant } from '../helper-apps/cortex-file-handler/src/security/storageGrant.js';
import { sections } from './assistantMemoryRecords.js';

let storage;
export function assistantMemory() {
    return (storage ??= new AssistantMemoryStorage(keyValueStorageClient, config.get('redisEncryptionKey'), {
        allowVolatile: process.env.NODE_ENV === 'test',
    }));
}

// Browser GraphQL requests carry a signed principal. Agent tools already bind
// their namespace after resolving the assistant and invoke storage directly.
export async function editorScope({ contextId, entityId }) {
    if (!contextId) throw new Error('Memory scope required.');
    const subject = getStorageGrant()?.claims?.sub;
    if (!subject) return contextId; // Trusted Cortex service API.
    if (!entityId && contextId === subject) return subject;
    if (!entityId) throw new Error('Memory scope not authorized.');
    const { loadEntityConfig } = await import('../pathways/system/entity/tools/shared/sys_entity_tools.js');
    const entity = await loadEntityConfig(entityId, { fresh: true });
    if (
        !entity ||
        entity.id !== entityId ||
        entity.useMemory === false ||
        entityMemoryContextId(entity, subject) !== contextId
    ) {
        throw new Error('Memory scope not authorized.');
    }
    return contextId;
}

// Only the server's authorized assistant tool dispatch can establish a signed
// tool context. GraphQL arguments cannot impersonate a resolved assistant.
const toolScope = new AsyncLocalStorage();
export function withMemoryToolScope(args, resolver, run) {
    if (args.toolFunction === 'storememory' && args._assistantMemoryEpoch == null) {
        throw new Error('Memory could not be loaded for this turn. Retry before saving.');
    }
    return toolScope.run(
        {
            id: args.memoryContextId || args.contextId,
            key: args.contextKey,
            notes: (resolver.memoryNoteReferences ??= new Map()),
            queues: (resolver.memoryWriteQueues ??= new Map()),
            resolver,
            read: args.assistantMemoryEnabled === true,
            write: args.memoryLearning === true,
        },
        run
    );
}

export function serializeMemoryWrite(run) {
    const scope = toolScope.getStore();
    if (!scope?.queues) return run();
    const prior = scope.queues.get(scope.id) || Promise.resolve();
    const current = prior.catch(() => {}).then(run);
    const tail = current.catch(() => {});
    scope.queues.set(scope.id, tail);
    return current.finally(() => {
        if (scope.queues.get(scope.id) === tail) scope.queues.delete(scope.id);
    });
}

export function getMemoryToolEpoch(args) {
    const scope = toolScope.getStore();
    return scope?.resolver?.assistantMemoryEpoch ?? args._assistantMemoryEpoch;
}

// Carry forward the turn's own just-committed revision for untouched handles
// from earlier SearchMemory calls, while invalidating handles for notes that
// were just replaced or forgotten. External concurrent writes still fail CAS.
export function advanceMemoryToolScope(previousRevision, nextState, editedIds = []) {
    const scope = toolScope.getStore();
    if (!scope || !nextState) return;
    if (nextState.epoch && scope.resolver) {
        scope.resolver.assistantMemoryEpoch = nextState.epoch;
    }
    const edited = new Set(editedIds.filter(Boolean));
    const prior = previousRevision || nextState.previousRevision;
    for (const [refKey, entry] of scope.notes.entries()) {
        if (entry.scope !== scope.id) continue;
        if (edited.has(entry.id)) {
            scope.notes.delete(refKey);
        } else if (prior && nextState.revision && entry.revision === prior) {
            entry.revision = nextState.revision;
        }
    }
}

// Short references let the model edit a searched note without transcribing
// database IDs and revisions. Both remain bound to the original search.
export function referenceMemoryNotes(result) {
    const scope = toolScope.getStore();
    if (!scope) return result;
    const page = JSON.parse(result);
    for (const note of page.notes) {
        const reference = 'note' + (scope.notes.size + 1);
        scope.notes.set(reference, { id: note.id, revision: page.revision, scope: scope.id });
        note.id = reference;
        // Give the answering model ready-to-paste code spans. Leave the
        // original note intact, including any non-ASCII punctuation.
        const compounds = note.content.match(/[\p{L}\p{M}\p{N}]+(?:[-_./][\p{L}\p{M}\p{N}]+)+/gu) || [];
        const identifiers = [
            ...new Set(compounds.filter((word) => /\p{L}/u.test(word) && /\p{N}/u.test(word))),
        ];
        if (identifiers.length) note.copyAsMarkdown = identifiers.slice(0, 8).map((word) => '`' + word + '`');
    }
    delete page.revision;
    return JSON.stringify(page);
}

export function resolveMemoryReference(id) {
    const scope = toolScope.getStore();
    if (!scope || !id) return;
    const reference = scope.notes.get(id);
    if (!reference || reference.scope !== scope.id)
        throw new Error('Search again for the note before using its ID.');
    return reference;
}

export function checkMemoryToolScope(args, write = false) {
    if (!getStorageGrant()?.claims?.sub) return;
    const scope = toolScope.getStore();
    if (
        !scope?.read ||
        (write && !scope.write) ||
        scope.id !== (args.memoryContextId || args.contextId) ||
        scope.key !== args.contextKey
    ) {
        throw new Error('Memory tool requires an authorized assistant.');
    }
}

export const editorFields = [...sections, 'memoryVersion', 'memoryLegacy'];

export function editorPatch(section, text) {
    if (typeof text !== 'string') throw new Error('Memory text required.');
    if (section !== 'memoryAll') {
        if (!editorFields.includes(section)) throw new Error('Unknown memory section.');
        return { [section]: text };
    }
    if (text === '') return Object.fromEntries(editorFields.map((name) => [name, '']));
    let values;
    try {
        values = JSON.parse(text);
    } catch {
        if (text.trimStart().startsWith('{') || text.trimStart().startsWith('['))
            throw new Error('Invalid memory archive. Original retained.');
        // Historical raw editor input changes only the user section.
        return { memoryUser: text };
    }
    if (!values || typeof values !== 'object' || Array.isArray(values))
        throw new Error('Invalid memory archive.');
    if (Object.keys(values).some((name) => !editorFields.includes(name)))
        throw new Error('Archive contains unsupported fields. Original retained.');
    const patch = {};
    for (const name of editorFields) {
        if (!Object.hasOwn(values, name)) continue;
        if (typeof values[name] !== 'string') throw new Error('Invalid memory section.');
        patch[name] = values[name];
    }
    if (!Object.keys(patch).length) throw new Error('No memory sections supplied.');
    return patch;
}
