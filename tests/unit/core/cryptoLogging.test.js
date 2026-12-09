import test from 'ava';
import { encrypt, decrypt } from '../../../lib/crypto.js';
import logger from '../../../lib/logger.js';

test.serial('crypto failures never log payloads or input-derived error details', t => {
    const messages = [];
    const original = { error: logger.error, warn: logger.warn };
    logger.error = (...args) => messages.push(args);
    logger.warn = (...args) => messages.push(args);
    t.teardown(() => Object.assign(logger, original));

    const sensitive = 'synthetic-credential-do-not-log';
    const invalidKey = { get length() { throw new Error(sensitive); } };
    t.is(encrypt(sensitive, invalidKey), null);
    t.is(decrypt(sensitive, invalidKey), null);
    t.is(decrypt(Symbol(sensitive), 'a'.repeat(64)), null);

    t.is(messages.length, 3);
    t.false(JSON.stringify(messages).includes(sensitive));
});
