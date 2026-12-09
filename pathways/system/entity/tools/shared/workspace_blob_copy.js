import { randomUUID } from 'node:crypto';

// Put Blob From URL is limited to 5000 MiB. Leave margin below that boundary;
// larger archives use Put Block From URL followed by one conditional commit.
export const SINGLE_COPY_LIMIT = 4 * 1024 ** 3;
export const COPY_BLOCK_BYTES = 256 * 1024 ** 2;

export async function copyCheckpointBlob(destination, sourceUrl, properties, options = {}, beforeCommit) {
    const bytes = properties.contentLength;
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || !properties.etag) {
        throw new Error('Checkpoint copy requires a verified size and source ETag');
    }
    const copyOptions = { ...options, sourceConditions: { ifMatch: properties.etag }, metadata: properties.metadata };
    if (bytes <= SINGLE_COPY_LIMIT) {
        await beforeCommit?.();
        return destination.syncUploadFromURL(sourceUrl, copyOptions);
    }
    const blocks = Math.ceil(bytes / COPY_BLOCK_BYTES);
    if (blocks > 50_000) throw new Error('Workspace checkpoint exceeds the block count limit');
    const prefix = randomUUID().replaceAll('-', '');
    const ids = Array.from({ length: blocks }, (_, i) => Buffer.from(`${prefix}${String(i).padStart(8, '0')}`).toString('base64'));
    let next = 0, failure;
    await Promise.all(Array.from({ length: Math.min(4, blocks) }, async () => {
        while (!failure && next < blocks) {
            const i = next++, offset = i * COPY_BLOCK_BYTES;
            try {
                await destination.stageBlockFromURL(ids[i], sourceUrl, offset, Math.min(COPY_BLOCK_BYTES, bytes - offset), {
                    sourceConditions: copyOptions.sourceConditions,
                });
            } catch (error) { failure ||= error; }
        }
    }));
    if (failure) throw failure;
    // Until this commit, the old destination is unchanged. A source mutation
    // fails a block's If-Match, and a concurrent publisher fails this commit.
    await beforeCommit?.();
    return destination.commitBlockList(ids, { ...options, metadata: properties.metadata });
}
