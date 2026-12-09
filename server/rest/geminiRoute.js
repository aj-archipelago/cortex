import { randomUUID } from 'node:crypto';
import { config } from '../../config.js';
import { modelEndpoints, selectEndpoint } from '../../lib/requestExecutor.js';
import { nativePassthrough, nativeRequestHeaders } from './nativePassthrough.js';
import { createWeeklyCostMiddleware } from './weeklyCostMiddleware.js';

// The dedicated namespace also supports v1 without changing OpenAI /v1/models.
const PREFIXES = ['/gemini/v1beta', '/gemini/v1', '/v1beta'];
const METHODS = new Set(['generateContent', 'streamGenerateContent', 'countTokens']);
const fail = (res, code, status, message) => res.status(code).json({ error: { code, status, message } });
const modelResource = endpoint => {
    try {
        const url = new URL(endpoint.url);
        const match = url.pathname.match(/^(.*\/models\/)([^/:]+)(?::(?:generateContent|streamGenerateContent|countTokens))?$/);
        return match ? { url, path: match[1] + match[2], id: match[2], vertex: match[1].includes('/publishers/google/') } : null;
    } catch { return null; }
};

export function registerGeminiRoute(app, pathways, aliases, _completionModels, _server, {
    costMiddleware = createWeeklyCostMiddleware(),
} = {}) {
    const resolve = alias => {
        const pathway = pathways[aliases[alias]];
        if (!pathway || pathway.disabled) return null;
        const model = modelEndpoints[pathway.model];
        if (!model?.type?.startsWith('GEMINI-') || !model.endpoints?.some(modelResource)) return null;
        return model;
    };
    const describe = (alias, model) => ({
        name: `models/${alias}`,
        baseModelId: modelResource(model.endpoints.find(modelResource)).id,
        displayName: model.metadata?.displayName || alias,
        inputTokenLimit: model.maxTokenLength,
        outputTokenLimit: model.maxReturnTokens,
        supportedGenerationMethods: [...METHODS],
    });

    for (const prefix of PREFIXES) {
        const discoveryHint = `Use GET ${prefix}/models to list registered model names and supported methods.`;
        app.get(`${prefix}/models`, (req, res) => {
            const pageSize = req.query.pageSize === undefined ? 100 : Number(req.query.pageSize);
            const offset = req.query.pageToken === undefined ? 0 : Number(req.query.pageToken);
            if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1000 ||
                !Number.isSafeInteger(offset) || offset < 0) {
                return fail(res, 400, 'INVALID_ARGUMENT', 'Invalid model pagination.');
            }
            const models = Object.keys(aliases).sort().flatMap(alias => {
                const model = resolve(alias);
                return model ? [describe(alias, model)] : [];
            });
            res.json({ models: models.slice(offset, offset + pageSize),
                ...(offset + pageSize < models.length ? { nextPageToken: String(offset + pageSize) } : {}) });
        });
        app.get(`${prefix}/models/:model`, (req, res) => {
            const model = resolve(req.params.model);
            if (!model) return fail(res, 404, 'NOT_FOUND', `Gemini model not found. ${discoveryHint}`);
            res.json(describe(req.params.model, model));
        });
        // Treat the colon and method as one path segment; no client-supplied
        // project, URL or action ever becomes an upstream routing instruction.
        app.post(`${prefix}/models/:operation`, (req, res, next) => {
            const match = req.params.operation.match(/^([a-zA-Z0-9._-]+):(generateContent|streamGenerateContent|countTokens)$/);
            const model = match && resolve(match[1]);
            if (!model) return fail(res, 404, 'NOT_FOUND', `Gemini model or method not found. ${discoveryHint}`);
            if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
                return fail(res, 400, 'INVALID_ARGUMENT', 'Expected a Gemini JSON request object.');
            }
            req.geminiRequest = { model, alias: match[1], method: match[2] };
            req.cortexUsageModel = match[1];
            req.cortexUsageStreaming = match[2] === 'streamGenerateContent';
            if (match[2] === 'countTokens') return next();
            return costMiddleware(req, res, next);
        }, async (req, res) => {
            const { model, alias, method } = req.geminiRequest;
            const endpoint = selectEndpoint(model);
            const resource = endpoint && modelResource(endpoint);
            if (!resource) return fail(res, 503, 'UNAVAILABLE', 'No Gemini endpoint is available.');
            const { url, path, vertex } = resource;
            url.pathname = `${path}:${method}`;
            for (const key of ['fields', 'prettyPrint']) {
                if (typeof req.query[key] === 'string') url.searchParams.set(key, req.query[key]);
            }
            if (req.cortexUsageStreaming) url.searchParams.set('alt', 'sse');
            const headers = nativeRequestHeaders(req, endpoint.headers);
            // Only model routing changes. Provider fields, signatures and
            // sampling choices remain exactly as supplied by the native client.
            let data = req.body;
            if (method === 'countTokens' && data.generateContentRequest) {
                const { generateContentRequest, ...countRequest } = data;
                // The Developer API wraps a full counting request; Vertex
                // accepts the same tokenizable fields at the top level.
                data = vertex ? { ...generateContentRequest, ...countRequest,
                    model: path.replace(/^\/v[^/]+\//, '') }
                    : { ...countRequest, generateContentRequest: { ...generateContentRequest, model: `models/${resource.id}` } };
            } else if (data.model) {
                data = { ...data, model: vertex ? path.replace(/^\/v[^/]+\//, '') : `models/${resource.id}` };
            }
            const requestId = randomUUID();
            req.cortexUsageRequestId = requestId;
            await nativePassthrough({ req, res, endpoint, requestId, modelName: alias,
                modelType: model.type, protocol: 'gemini', meterUsage: method !== 'countTokens',
                prepareRequest: async () => {
                    if (vertex) {
                        const helper = config.get('gcpAuthTokenHelper');
                        if (!helper) throw new Error('Vertex authentication is not configured');
                        headers.authorization = `Bearer ${await helper.getAccessToken()}`;
                    }
                    return { url: url.toString(), headers, data };
                },
            });
        });
    }
}
