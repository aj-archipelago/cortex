import { normalizeUsage } from '../../lib/normalizeUsage.js';
import { weeklyCostLimits } from './weeklyCostMiddleware.js';
// rest/restUtils.js
// Shared utilities used by multiple REST route handlers

import pubsub from '../pubsub.js';
import { requestState } from '../requestState.js';
import logger from '../../lib/logger.js';
import tokenUsageStore from '../../lib/TokenUsageStore.js';
import { buildTokenUsageEventKey } from '../../lib/tokenUsageEventKey.js';
import { v4 as uuidv4 } from 'uuid';

// --- Shared streaming helpers ---

const startSSEStream = (res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
};

const safeUnsubscribe = async (subscription) => {
    if (subscription) {
        try {
            const subPromiseResult = await subscription;
            if (subPromiseResult && pubsub.subscriptions?.[subPromiseResult]) {
                pubsub.unsubscribe(subPromiseResult);
            }
        } catch (error) {
            logger.warn(`Pubsub unsubscribe threw error: ${error}`);
        }
    }
};

const fireStreamResolver = (requestId) => {
    const state = requestState[requestId];
    // A disconnect or registration expiry can retire it before SSE setup ends.
    if (!state || state.canceled || state.started) return;
    const { resolver, args } = state;
    state.useRedis = false;
    state.started = true;
    resolver && resolver(args);
};

// --- Model resolution ---

const resolveModelName = (modelName, openAIChatModels, openAICompletionModels, isChat = false) => {
    if (modelName.startsWith('ollama-')) {
        const pathwayName = isChat ? 'sys_ollama_chat' : 'sys_ollama_completion';
        return { pathwayName, isOllama: true };
    } else {
        const modelMap = isChat ? openAIChatModels : openAICompletionModels;
        const pathwayName = modelMap[modelName] || modelMap['*'];
        return { pathwayName, isOllama: false };
    }
};

const handleModelNotFound = (res, modelName) => {
    res.status(404).json({
        error: `Model ${modelName} not found.`,
    });
};

// --- Response data helpers ---

const extractResponseData = (pathwayResponse) => {
    if (typeof pathwayResponse === 'string') {
        return { resultText: pathwayResponse, resultData: null };
    }
    return {
        resultText: pathwayResponse.result || "",
        resultData: pathwayResponse.resultData || null
    };
};

const readErrorResponseData = async (responseData, maxBytes = 64 * 1024) => {
    if (!responseData || typeof responseData[Symbol.asyncIterator] !== 'function') {
        return responseData;
    }

    const chunks = [];
    let bytesRead = 0;

    for await (const chunk of responseData) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = maxBytes - bytesRead;
        if (remaining <= 0) break;

        chunks.push(buffer.subarray(0, remaining));
        bytesRead += Math.min(buffer.length, remaining);
        if (bytesRead >= maxBytes) break;
    }

    const content = Buffer.concat(chunks).toString('utf8');
    if (!content) return null;

    try {
        return JSON.parse(content);
    } catch {
        return { rawContent: content };
    }
};

const logTokenUsage = ({ req, usage, model, route, requestId }) => {
    if (!req || !usage) return;
    if (req._cortexUsageLogged) return;

    const apiKeyId = req.cortexApiKeyId || 'local';

    const normalized = normalizeUsage(usage) || usage;
    if (!normalized || (
        normalized.input_tokens == null &&
        normalized.output_tokens == null &&
        normalized.total_tokens == null &&
        normalized.cache_creation_input_tokens == null &&
        normalized.cache_read_input_tokens == null
    )) {
        return;
    }

    req._cortexUsageLogged = true;

    const payload = {
        event: 'token_usage',
        api_key_id: apiKeyId,
        input_tokens: normalized.input_tokens ?? null,
        output_tokens: normalized.output_tokens ?? null,
        total_tokens: normalized.total_tokens ?? null,
        cache_creation_input_tokens: normalized.cache_creation_input_tokens ?? null,
        cache_read_input_tokens: normalized.cache_read_input_tokens ?? null,
        server_tool_use: normalized.server_tool_use ?? null,
        model: model || req.cortexUsageModel || req.body?.model || null,
        route: route || req.path || null,
        request_id: requestId || null,
        stream: req.cortexUsageStreaming ?? Boolean(req.body?.stream)
    };
    // Start the durable debit immediately, rather than waiting for the buffered
    // analytics writer. In-flight requests may finish after the cap is reached.
    weeklyCostLimits.record(req, payload).catch(error => {
        logger.error(`Weekly cost accounting failed: ${error.name || 'Error'} (${error.code || 'unknown'})`);
    });
    payload.event_key = buildTokenUsageEventKey(payload);

    try {
        logger.info(JSON.stringify(payload));
    } catch (error) {
        logger.warn(`token_usage log failed: ${error?.message || error}`);
        try {
            logger.info(JSON.stringify({
                event: 'token_usage',
                api_key_id: apiKeyId,
                error: 'serialize_failed'
            }));
        } catch {
            // Swallow logging failures to avoid impacting request handling
        }
    }

    // Persist to MongoDB for the usage portal
    tokenUsageStore.log(payload);
};

const normalizeResponseOutputText = (payload) => {
    if (!payload || typeof payload !== 'object') return '';

    const responsePayload = payload.response && typeof payload.response === 'object'
        ? payload.response
        : payload;

    if (typeof responsePayload.output_text === 'string' && responsePayload.output_text) {
        return responsePayload.output_text;
    }

    if (Array.isArray(responsePayload.output)) {
        return responsePayload.output
            .flatMap((item) => {
                if (!item || !Array.isArray(item.content)) return [];
                return item.content
                    .filter((part) => part && typeof part === 'object')
                    .map((part) => {
                        if (typeof part.text === 'string') return part.text;
                        if (typeof part.delta === 'string') return part.delta;
                        return '';
                    });
            })
            .filter((text) => text)
            .join('');
    }

    return '';
};

const isLikelyRequestId = (value) => {
    if (typeof value !== 'string') return false;
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.trim());
};

const extractPathwayErrorMessage = (pathwayResponse) => {
    if (typeof pathwayResponse === 'string') {
        return pathwayResponse.startsWith('[ERROR]')
            ? pathwayResponse.replace(/^\[ERROR\]\s*/, '')
            : '';
    }
    if (!pathwayResponse || typeof pathwayResponse !== 'object') return '';

    const { errors } = pathwayResponse;
    if (Array.isArray(errors) && errors.length > 0) {
        const firstError = errors[0];
        if (typeof firstError === 'string') return firstError;
        if (firstError && typeof firstError.message === 'string') return firstError.message;
    }
    if (typeof errors === 'string') {
        return errors;
    }

    return '';
};

const parseToolCalls = (resultData, resultText) => {
    let messageContent = resultText;
    let toolCalls = null;
    let functionCall = null;
    let finishReason = 'stop';
    let usage = null;

    // First check if we have structured response data from the pathway response
    if (resultData) {
        try {
            const parsedResultData = typeof resultData === 'string' ? JSON.parse(resultData) : resultData;

            // resultData contains the full CortexResponse object
            if (parsedResultData && parsedResultData.toolCalls) {
                toolCalls = parsedResultData.toolCalls;
                finishReason = 'tool_calls';
            } else if (parsedResultData && parsedResultData.functionCall) {
                functionCall = parsedResultData.functionCall;
                finishReason = 'function_call';
            }
            if (parsedResultData && parsedResultData.usage) {
                usage = normalizeUsage(parsedResultData.usage);
            }
        } catch (e) {
            // If parsing structured response fails, continue with regular parsing
        }
    }

    // If no tool data found, try parsing the result text as before for backward compatibility
    if (!toolCalls && !functionCall) {
        try {
            const parsedResponse = JSON.parse(resultText);

            // Check if this is a tool calls response
            if (parsedResponse.role === 'assistant' && parsedResponse.hasOwnProperty('tool_calls')) {
                if (parsedResponse.tool_calls) {
                    toolCalls = parsedResponse.tool_calls;
                    messageContent = parsedResponse.content || "";
                    finishReason = 'tool_calls';
                }
            } else if (parsedResponse.tool_calls) {
                toolCalls = parsedResponse.tool_calls;
                messageContent = parsedResponse.content || "";
                finishReason = 'tool_calls';
            }
            // Check if this is a legacy function call response
            else if (parsedResponse.role === 'assistant' && parsedResponse.hasOwnProperty('function_call')) {
                if (parsedResponse.function_call) {
                    functionCall = parsedResponse.function_call;
                    messageContent = parsedResponse.content || "";
                    finishReason = 'function_call';
                }
            } else if (parsedResponse.function_call) {
                functionCall = parsedResponse.function_call;
                messageContent = parsedResponse.content || "";
                finishReason = 'function_call';
            }
        } catch (e) {
            // If parsing fails, treat as regular text response
            messageContent = resultText;
        }
    }

    return { messageContent, toolCalls, functionCall, finishReason, usage };
};

const generateResponseId = (prefix) => {
    const requestId = uuidv4();
    return `${prefix}-${requestId}`;
};

export {
    startSSEStream,
    safeUnsubscribe,
    fireStreamResolver,
    resolveModelName,
    handleModelNotFound,
    extractResponseData,
    readErrorResponseData,
    normalizeUsage,
    logTokenUsage,
    normalizeResponseOutputText,
    isLikelyRequestId,
    extractPathwayErrorMessage,
    parseToolCalls,
    generateResponseId,
};
