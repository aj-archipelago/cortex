import { createHmac, timingSafeEqual } from 'node:crypto';
import { getEntityStore } from './MongoEntityStore.js';

export async function publishedTaskSubject(
    scope,
    args,
    store = getEntityStore(),
) {
    const invalid = () => {
        throw new Error('Invalid published Task execution scope');
    };
    if (typeof scope !== 'string' || scope.length > 1600) invalid();
    const fields = JSON.parse(scope);
    if (!Array.isArray(fields) || fields.length !== 7) invalid();
    const [kind, id, run, entity, subject, expiry, mac] = fields;
    if (
        !(kind === 'endpoint'
            ? /^[a-f0-9]{64}$/.test(id)
            : kind === 'assistant' && id === entity) ||
        run !== args.contextId ||
        entity !== args.entityId ||
        typeof subject !== 'string' ||
        !subject ||
        !Number.isSafeInteger(expiry) ||
        expiry < Date.now() ||
        expiry > Date.now() + 305000 ||
        !/^[a-f0-9]{64}$/.test(mac)
    )
        invalid();
    const publication = await store.findTaskPublication(id, kind);
    if (
        !publication ||
        (kind === 'endpoint' &&
            (publication.assistantId !== entity ||
                publication.ownerContextId !== subject))
    )
        invalid();
    const expected = createHmac('sha256', publication.bridgeToken)
        .update(JSON.stringify(fields.slice(0, -1)))
        .digest();
    if (!timingSafeEqual(expected, Buffer.from(mac, 'hex'))) invalid();
    return subject;
}
