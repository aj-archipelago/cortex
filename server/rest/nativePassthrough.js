import { performance } from 'node:perf_hooks';
import { config } from '../../config.js';
import { applyEndpointAuth } from '../../lib/azureAuthTokenHelper.js';
import logger from '../../lib/logger.js';
import { axios, buildLimiterScheduleOptions } from '../../lib/requestExecutor.js';
import { markWeeklyCostUpstreamRejected } from './weeklyCostMiddleware.js';
import { logTokenUsage } from './restUtils.js';
import { createNativeUsageObserver, RESPONSE_TERMINALS } from './nativeUsageObserver.js';

const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-connection'];

const PRE_CONNECT_ERROR_CODES = new Set(['ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND']);

// Only retry transport failures that occur before a TLS/HTTP request is established
// A bare ECONNRESET can also arrive after the upstream accepted the POST.
export function isPreConnectTransportError(error) {
    if (!error || error.response) return false;
    const message = String(error.message || '');
    if (/disconnected before secure TLS connection was established/i.test(message)) return true;
    return PRE_CONNECT_ERROR_CODES.has(error.code);
}

// Forward protocol features, never the caller's Cortex credentials or routing
// headers. Provider credentials continue to come from the selected endpoint.
export function nativeRequestHeaders(req, endpointHeaders = {}, defaults = {}) {
    const headers = { 'content-type': 'application/json', 'accept-encoding': 'identity', ...defaults };
    for (const name of ['accept', 'accept-encoding', 'anthropic-version', 'anthropic-beta',
        'openai-beta', 'x-goog-api-client', 'idempotency-key', 'x-client-request-id']) {
        if (req.headers?.[name] != null) headers[name] = req.headers[name];
    }
    for (const [name, value] of Object.entries(endpointHeaders)) headers[name.toLowerCase()] = value;
    return headers;
}

function forwardHeaders(res, response) {
    const headers = response.headers || {};
    const excluded = new Set([...HOP_BY_HOP,
        ...String(headers.connection || '').toLowerCase().split(',').map(value => value.trim())]);
    res.statusCode = response.status;
    if (response.statusText) res.statusMessage = response.statusText;
    for (const [name, value] of Object.entries(headers)) {
        if (value != null && !excluded.has(name.toLowerCase())) res.setHeader(name, value);
    }
    res.flushHeaders();
}

// All native REST providers share this transport. Stream/non-stream/error bodies
// take the same byte path. No parser, accounting promise, retry, or synthetic SSE
// event sits between the upstream readable and downstream writable.
export async function nativePassthrough({ req, res, endpoint, requestId, modelName, modelType,
    protocol, prepareRequest, meterUsage = true }) {
    const streaming = req.cortexUsageStreaming ?? Boolean(req.body?.stream);
    const requestedModel = req.cortexUsageModel ?? req.body?.model;
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    const abortController = new AbortController();
    let incoming, observer, completed = false, upstreamEnded = false;
    let disconnected;
    const connectionClosed = new Promise(resolve => { disconnected = resolve; });
    const timing = { limiter_ms: null, upstream_headers_ms: null, first_byte_ms: null, first_event_observed_ms: null };
    let bytes = 0, upstreamStatus = null, providerRequestId = null, upstreamError = null;
    req.cortexUsageStreamState = 'open';

    const finalize = outcome => {
        if (completed) return;
        completed = true;
        const duration = elapsed();
        req.off?.('aborted', onAbort);
        res.off('close', onClose);
        res.off('finish', onFinish);
        res.off('error', onDisconnect);
        observer?.end();
        // Logging waits for observation, never the HTTP response. No payloads,
        // provider URLs, auth headers, or error messages enter this event.
        Promise.resolve(observer?.done).then(() => {
            const event = {
                event: 'native_passthrough_finished', request_id: requestId, route: req.path,
                model: modelName, requested_model: requestedModel, provider_type: modelType,
                endpoint: endpoint.name || null, provider_request_id: providerRequestId,
                stream: streaming, status: upstreamStatus, outcome,
                upstream_ended: upstreamEnded, upstream_error: upstreamError, bytes,
                ...timing, duration_ms: duration, ...observer?.state,
            };
            if (outcome === 'completed' && upstreamEnded && streaming && upstreamStatus >= 200 && upstreamStatus < 300 && !observer?.state.terminal_seen) {
                event.outcome = observer?.state.observation_error ? 'upstream_eof_unverified' : 'upstream_eof_without_terminal';
            } else if (outcome === 'completed' && ['error', 'response.failed', 'response.incomplete', 'response.cancelled'].includes(observer?.state.terminal_event)) {
                event.outcome = 'upstream_terminal_error';
            }
            try { logger.info(JSON.stringify(event)); } catch { /* diagnostics cannot affect transport */ }
        });
    };
    const stopUpstream = () => {
        abortController.abort();
        incoming?.destroy();
    };
    const onDisconnect = () => {
        if (completed) return;
        if (req.cortexUsageStreamState === 'open') req.cortexUsageStreamState = 'client_disconnected';
        finalize('downstream_closed');
        disconnected(null);
        stopUpstream();
    };
    const onAbort = () => {
        if (completed) return;
        req.cortexUsageStreamState = 'client_aborted';
        onDisconnect();
    };
    const onClose = () => { if (!res.writableFinished) onDisconnect(); };
    const onFinish = () => finalize(upstreamStatus >= 400 ? 'upstream_http_error' : 'completed');
    const onUpstreamError = error => {
        if (completed) return;
        upstreamError = error?.code || 'upstream_premature_close';
        req.cortexUsageStreamState = 'upstream_error';
        finalize('upstream_error');
        stopUpstream();
        // Once headers/body have been relayed a new JSON/SSE error would corrupt
        // the provider protocol. Preserve the transport failure as a disconnect.
        res.destroy();
    };
    req.once?.('aborted', onAbort);
    // Classify transport closure before the earlier budget settlement listener.
    res.prependOnceListener('close', onClose);
    res.once('finish', onFinish);
    res.once('error', onDisconnect);
    if (req.aborted) { onAbort(); return; }
    if (res.destroyed) { onDisconnect(); return; }

    try {
        const scheduled = endpoint.limiter.schedule(buildLimiterScheduleOptions(requestId), async () => {
            if (abortController.signal.aborted) return null;
            timing.limiter_ms = elapsed();
            const request = await prepareRequest();
            if (abortController.signal.aborted) return null;
            const headers = await applyEndpointAuth(endpoint, request.headers, {
                azureAuthTokenHelper: config.get('azureAuthTokenHelper'),
            });
            const requestConfig = {
                ...request, headers, method: 'POST', responseType: 'stream',
                // Disable implicit JSON, compression, redirect and cache handling.
                // The status, headers, and bytes all belong to the provider.
                decompress: false, maxRedirects: 0, validateStatus: () => true,
                cache: false, timeout: 600000, signal: abortController.signal,
            };
            if (meterUsage) req.weeklyCostUpstreamStarted = true;
            try {
                return await axios(requestConfig);
            } catch (error) {
                if (abortController.signal.aborted || completed || res.headersSent || !isPreConnectTransportError(error)) {
                    throw error;
                }
                logger.warn(`[${requestId}] Retrying native passthrough once after pre-connect error: ${error.code || error.message}`);
                await new Promise(resolve => setTimeout(resolve, 200));
                if (abortController.signal.aborted || completed || res.headersSent) return null;
                return axios(requestConfig);
            }
        });
        const response = await Promise.race([scheduled, connectionClosed]);
        if (!response || completed) { response?.data?.destroy(); return; }
        timing.upstream_headers_ms = elapsed();
        upstreamStatus = response.status;
        providerRequestId = response.headers?.['x-request-id'] || response.headers?.['request-id']
            || response.headers?.['apim-request-id'] || null;
        markWeeklyCostUpstreamRejected(req, { response });
        incoming = response.data;
        observer = createNativeUsageObserver({
            protocol, streaming: upstreamStatus >= 200 && upstreamStatus < 300 && streaming,
            encoding: response.headers?.['content-encoding'],
            candidateCount: req.body?.generationConfig?.candidateCount,
            onEvent: event => {
                timing.first_event_observed_ms ??= elapsed();
                if (RESPONSE_TERMINALS.has(event) || ['error', 'message_stop', '[DONE]', 'gemini.finish', 'gemini.blocked'].includes(event)) {
                    req.cortexUsageTerminalEvent = event;
                }
            },
            onUsage: (usage, reportedModel) => {
                if (!meterUsage || upstreamStatus < 200 || upstreamStatus >= 300) return false;
                if (protocol === 'gemini' && req.body?.cacheControl?.mode === 'off' && usage.input_tokens != null && !usage.cache_read_input_tokens) {
                    usage.cache_creation_input_tokens ??= 0;
                }
                // A Gemini modelVersion can be a revision absent from the rate card.
                const billingModel = req.geminiRequest?.model?.emulateOpenAIChatModel || reportedModel || modelName;
                logTokenUsage({ req, usage, model: billingModel, route: req.path, requestId });
                return Boolean(req._cortexUsageLogged);
            },
        });
        req.cortexUsageObservation = observer.done;
        incoming.once('error', onUpstreamError);
        incoming.once('aborted', () => onUpstreamError());
        incoming.once('end', () => {
            upstreamEnded = true;
            req.cortexUsageStreamState = 'upstream_ended';
            observer.end();
        });
        incoming.once('close', () => { if (!upstreamEnded) onUpstreamError(); });
        forwardHeaders(res, response);
        // pipe implements downstream backpressure. The data observer is attached
        // afterwards so each buffer is written before being queued for inspection.
        incoming.pipe(res);
        incoming.on('data', chunk => {
            timing.first_byte_ms ??= elapsed();
            bytes += chunk.length;
            observer.write(chunk);
        });
    } catch (error) {
        if (completed) return;
        markWeeklyCostUpstreamRejected(req, error);
        upstreamError = error.code || 'upstream_request_failed';
        req.cortexUsageStreamState = 'upstream_error';
        finalize('upstream_request_error');
        stopUpstream();
        if (res.headersSent) res.destroy();
        else {
            // There is no provider response to preserve (DNS, timeout, limiter,
            // auth setup). Return a real gateway failure, never HTTP 200 SSE.
            const timeout = error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT';
            res.status(timeout ? 504 : 502).json({ error: {
                type: 'upstream_error', message: timeout ? 'Upstream request timed out.' : 'Upstream request failed.',
            } });
        }
    }
}
