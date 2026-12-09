import test from 'ava';
import { encryptSecret, decryptSecret, validateSecret } from '../../../lib/secretCrypto.js';
import { redactToolArguments } from '../../../lib/secretRedaction.js';
import { requireExecutionIdentity, withAssistantExecutionUser } from '../../../lib/assistantExecution.js';
const key = 'a'.repeat(64);
test('credential encryption fails closed and authenticates ciphertext', t => {
    for (const invalid of [null, '', 'bad', 'z'.repeat(64)]) t.throws(() => encryptSecret('private', invalid));
    const cipher = encryptSecret('private', key);
    t.not(cipher, 'private');
    t.is(decryptSecret(cipher, key), 'private');
    t.is(decryptSecret(cipher, 'b'.repeat(64)), null);
});
test('secret names and values cannot inject environment entries or exceed limits', t => {
    for (const name of ['A\nB', '__proto__', 'A'.repeat(129)]) t.throws(() => validateSecret(name, 'value'));
    t.throws(() => validateSecret('KEY', undefined));
    t.throws(() => validateSecret('KEY', 'x'.repeat(65537)));
    t.notThrows(() => validateSecret('KEY', null));
});
test('nested calls cannot replace authenticated identity', async t => {
    await withAssistantExecutionUser('alice', () => withAssistantExecutionUser('bob', () => {
        t.is(requireExecutionIdentity('alice'), 'alice');
        t.throws(() => requireExecutionIdentity('bob'));
    }));
});
test('schema sensitivity and nested credentials are removed before logging', t => {
    const result = redactToolArguments({ value: 'private', nested: { Authorization: 'Bearer private', refresh_token: 'private', 'api-key': 'private' }, name: 'KEY' }, { properties: { value: { writeOnly: true } } });
    t.false(JSON.stringify(result).includes('private'));
    t.is(result.name, 'KEY');
});
