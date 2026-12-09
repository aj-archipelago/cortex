import test from 'ava';
import { protectConsole, redactSasToken, sanitizeForLogging } from '../src/utils/logSecurity.js';

test('request and response logs strip queries regardless of storage provider', t => {
  for (const host of ['storage.googleapis.com', 'example.blob.core.windows.net', 'cdn.example.test']) {
    const path = `https://${host}/bucket/file`;
    const url = `${path}?X-Goog-Date=fixture&X-Goog-Signature=fixture`;
    t.is(redactSasToken(url), `${path}?[REDACTED]`);
    t.deepEqual(sanitizeForLogging({ urls: [url, path] }), { urls: [`${path}?[REDACTED]`, path] });
  }
});

test('console diagnostics discard signed payloads including encoded URLs in errors', t => {
  const lines = [];
  const sink = Object.fromEntries(['log', 'info', 'warn', 'error', 'debug'].map(key => [key, value => lines.push(value)]));
  protectConsole(sink);
  sink.error('provider failed', new Error(encodeURIComponent('https://cdn.test/file?Signature=fixture')));
  sink.warn('input %o', { url: 'https://storage.test/a?X-Amz-Signature=fixture' });
  sink.info('status %d', 200);
  t.deepEqual(lines, ['[Signed URL payload omitted]', '[Signed URL payload omitted]', 'status 200']);
});
