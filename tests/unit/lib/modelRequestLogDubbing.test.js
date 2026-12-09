import test from 'ava';
import { buildPriorityMediaInput } from '../../../server/plugins/replicatePriorityMedia.js';
import { buildModelRequestLogBase, fingerprint } from '../../../lib/modelRequestLog.js';

test.serial('latency tracing accepts the real Replicate dubbing input without leaking its source', t => {
    const previous = process.env.CORTEX_LATENCY_TRACE;
    process.env.CORTEX_LATENCY_TRACE = '1';
    try {
        for (const source of [
            { inputVideos: ['https://example.com/private-source.mp4?sig=private-signature'] },
            { sourceUrl: 'https://example.com/private-source.mp4?sig=private-signature' },
        ]) {
            const input = buildPriorityMediaInput('replicate-elevenlabs-dubbing', '', {
                ...source,
                sourceLanguage: 'ar',
                targetLanguage: 'en',
            });
            const original = JSON.stringify(input);
            const result = buildModelRequestLogBase({
                url: 'https://api.replicate.com/v1/models/elevenlabs/dubbing/predictions',
                data: { input },
            });
            t.is(result.prefixHash, fingerprint([]));
            t.is(JSON.stringify(input), original);
            t.false(JSON.stringify(result).includes('private-source'));
            t.false(JSON.stringify(result).includes('private-signature'));
        }
    } finally {
        if (previous === undefined) delete process.env.CORTEX_LATENCY_TRACE;
        else process.env.CORTEX_LATENCY_TRACE = previous;
    }
});

test.serial('disabled latency tracing accepts dubbing input without adding fingerprints', t => {
    const previous = process.env.CORTEX_LATENCY_TRACE;
    delete process.env.CORTEX_LATENCY_TRACE;
    try {
        const result = buildModelRequestLogBase({ data: { input: { source_url: 'https://example.com/source.mp4' } } });
        t.false(Object.hasOwn(result, 'prefixHash'));
    } finally {
        if (previous === undefined) delete process.env.CORTEX_LATENCY_TRACE;
        else process.env.CORTEX_LATENCY_TRACE = previous;
    }
});

test.serial('latency tracing preserves array prefix hashes and accepts text inputs', t => {
    const previous = process.env.CORTEX_LATENCY_TRACE;
    process.env.CORTEX_LATENCY_TRACE = '1';
    try {
        const messages = [{ role: 'system', content: 'system' }, { role: 'user', content: 'last' }];
        const contents = [{ role: 'user', parts: [{ text: 'first' }] }, { role: 'user', parts: [{ text: 'last' }] }];
        const inputs = [{ role: 'user', content: 'first' }, { role: 'user', content: 'last' }];
        for (const data of [{ messages }, { contents }, { input: inputs }, { messages, contents, input: inputs }]) {
            const sequence = data.messages || data.contents || data.input;
            const original = JSON.stringify(data);
            t.is(buildModelRequestLogBase({ data }).prefixHash, fingerprint(sequence.slice(0, -1)));
            t.is(JSON.stringify(data), original);
        }
        for (const input of ['private text', {}, null, undefined]) {
            t.is(buildModelRequestLogBase({ data: { input } }).prefixHash, fingerprint([]));
        }
    } finally {
        if (previous === undefined) delete process.env.CORTEX_LATENCY_TRACE;
        else process.env.CORTEX_LATENCY_TRACE = previous;
    }
});
