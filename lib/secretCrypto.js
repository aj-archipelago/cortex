import { encrypt, decrypt } from './crypto.js';

// Credential writes must never use the optional-encryption cache behavior.
export function secretEncryptionKey(key) {
    if (typeof key === 'string' && /^[a-fA-F0-9]{64}$/.test(key)) return Buffer.from(key, 'hex');
    if (Buffer.isBuffer(key) && key.length === 32) return key;
    throw new Error('Secret encryption is unavailable: configure a valid 256-bit key');
}
export function validateSecret(name, value) {
    if (typeof name !== 'string' || !/^[A-Z_][A-Z0-9_]{0,127}$/i.test(name) || ['__proto__', 'constructor', 'prototype'].includes(name))
        throw new Error('Secret names must use letters, numbers and underscores (maximum 128 characters)');
    if (value !== null && (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > 65536))
        throw new Error('Secret values must be text up to 64 KiB, or null to delete');
}
export function encryptSecret(value, key) {
    const encrypted = encrypt(value, secretEncryptionKey(key));
    if (!encrypted) throw new Error('Failed to encrypt secret');
    return encrypted;
}
export function decryptSecret(value, key) {
    // Keep legacy CBC/plaintext reads with a configured key; never rewrite implicitly.
    return decrypt(value, secretEncryptionKey(key));
}
