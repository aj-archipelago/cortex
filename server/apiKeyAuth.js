import { createHash } from 'node:crypto';

export const isGeminiApiPath = path => /^\/(?:gemini\/v1(?:beta)?|v1beta)(?:\/|$)/.test(path || '');

// Keep the established credential precedence. Gemini query keys are accepted
// only on its API namespace and are covered by telemetry query redaction.
export function createApiKeyMiddleware(apiKeys) {
    return (req, res, next) => {
        let key = req.headers['cortex-api-key'] || req.query['cortex-api-key'];
        if (!key) {
            key = req.headers.authorization;
            key = key?.startsWith('Bearer ') ? key.slice(7) : key;
        }
        key ||= req.headers['x-api-key'];
        if (!key && isGeminiApiPath(req.path)) key = req.headers['x-goog-api-key'] || req.query.key;
        if (typeof key !== 'string' || !apiKeys.includes(key)) {
            res.status(401).set('WWW-Authenticate', 'Cortex-Api-Key')
                .set('X-Cortex-Api-Key-Info', 'Server requires Cortex API Key');
            if (req.baseUrl === '/graphql' || req.headers['content-type'] === 'application/graphql') {
                return res.json({ errors: [{ message: 'Unauthorized', extensions: { code: 'UNAUTHENTICATED' } }] });
            }
            if (isGeminiApiPath(req.path)) {
                return res.json({ error: { code: 401, status: 'UNAUTHENTICATED', message: 'A valid Cortex API key is required.' } });
            }
            return res.send('Unauthorized');
        }
        req.cortexApiKeyId = createHash('sha256').update(key).digest('hex').slice(0, 12);
        next();
    };
}
