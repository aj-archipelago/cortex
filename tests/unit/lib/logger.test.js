import test from 'ava';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import winston from 'winston';
import logger, { formatLogLine, normalizeLogMessage } from '../../../lib/logger.js';

const ANSI_ESCAPE_PATTERN = /\x1b\[[0-9;]*m/;

test('formatLogLine emits plain timestamped single-line logs', t => {
    const line = formatLogLine({
        timestamp: '2026-05-06T20:00:00.000Z',
        level: 'info',
        message: 'first line\nsecond line',
    });

    t.is(line, '2026-05-06T20:00:00.000Z info: first line\\nsecond line');
    t.false(ANSI_ESCAPE_PATTERN.test(line));
});

test('normalizeLogMessage stringifies structured payloads without ANSI formatting', t => {
    const message = normalizeLogMessage({
        event: 'token_usage',
        request_id: 'resp_123',
        stream: true,
    });

    t.is(message, '{"event":"token_usage","request_id":"resp_123","stream":true}');
    t.false(ANSI_ESCAPE_PATTERN.test(message));
});

test('signed provider inputs and surrounding private content are omitted from log output', t => {
    const url = 'https://example.test/blob?se=test&sig=synthetic-value';
    for (const input of [url, encodeURIComponent(url), url.replace('&sig=', '&X-Goog-Signature=')]) {
        const line = formatLogLine({ level: 'error', message: new Error('private content ' + input) });
        t.true(line.endsWith('error: [Signed URL payload omitted]'));
    }
});

test.serial('additional transports receive only a safe record for signed errors and metadata', async t => {
    const stream = new PassThrough({ objectMode: true });
    const transport = new winston.transports.Stream({ stream });
    logger.add(transport);
    try {
        for (const input of [
            new Error('provider echoed https://storage.test/a?sig=fixture'),
            { message: 'private prompt', details: { url: 'https://storage.test/a?X-Goog-Signature=fixture' } },
        ]) {
            const next = once(stream, 'data');
            logger.error(input);
            const [record] = await next;
            t.is(record.message, '[Signed URL payload omitted]');
            t.deepEqual(Object.keys(record).sort(), ['level', 'message', 'timestamp']);
            t.false(Reflect.ownKeys(record).some(key => String(record[key]).includes('fixture')));
        }
    } finally {
        logger.remove(transport);
        stream.destroy();
    }
});
