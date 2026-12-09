import { format } from 'node:util';

const signedQuery = /(?:[?&]|%3f|%26)(?:amp;)?(?:sig|signature|x-goog-signature|x-amz-signature)(?:=|%3d)/i;

// SDK errors and FFmpeg diagnostics may embed signed URLs inside multiline output.
export function protectConsole(target) {
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
    const write = target[method].bind(target);
    target[method] = (...args) => {
      const line = format(...args);
      write(signedQuery.test(line) ? '[Signed URL payload omitted]' : line);
    };
  }
}

/**
 * Security utilities for logging - redacts sensitive information from logs
 */

/**
 * Redacts contextId for security in logs - shows first 4 and last 4 characters
 * @param {string|null|undefined} contextId - The contextId to redact
 * @returns {string} - Redacted contextId (e.g., "abcd...xyz1") or empty string if null/undefined
 */
export function redactContextId(contextId) {
  if (!contextId || typeof contextId !== 'string') return '';
  
  // If contextId is 8 characters or less, just show first 2 and last 2
  if (contextId.length <= 8) {
    if (contextId.length <= 4) {
      return '****'; // Too short to show anything meaningful
    }
    return `${contextId.substring(0, 2)}...${contextId.substring(contextId.length - 2)}`;
  }
  
  // Show first 4 and last 4 characters for longer IDs
  return `${contextId.substring(0, 4)}...${contextId.substring(contextId.length - 4)}`;
}

/** Strip URL query strings before writing request and response diagnostics. */
export function redactSasToken(value) {
  if (typeof value !== 'string') return value;
  return value.replace(/(https?:\/\/[^\s?#"'<>]+)\?[^\s"'<>]*/gi, '$1?[REDACTED]');
}

/**
 * Recursively sanitizes an object by redacting SAS tokens from URLs and contextIds
 * @param {any} obj - The object to sanitize
 * @returns {any} - Sanitized copy of the object
 */
export function sanitizeForLogging(obj) {
  if (obj === null || obj === undefined) return obj;
  
  if (typeof obj === 'string') {
    return redactSasToken(obj);
  }
  
  if (Array.isArray(obj)) {
    return obj.map(item => sanitizeForLogging(item));
  }
  
  if (typeof obj === 'object') {
    const sanitized = {};
    for (const [key, value] of Object.entries(obj)) {
      // Redact contextId fields specifically
      if (key === 'contextId' && typeof value === 'string') {
        sanitized[key] = redactContextId(value);
      } else {
        sanitized[key] = sanitizeForLogging(value);
      }
    }
    return sanitized;
  }
  
  return obj;
}

