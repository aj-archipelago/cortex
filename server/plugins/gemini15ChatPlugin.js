// gemini15ChatPlugin.js
import ModelPlugin from './modelPlugin.js';
import logger from '../../lib/logger.js';
import { resolveReasoningEffort } from '../../lib/reasoningEffort.js';
import {
    defaultGeminiContextCache,
    isContextCacheRequested,
    parseVertexModelEndpoint,
    splitCacheablePrefix,
    buildCachedGenerateBody,
    isMissingCachedContentError,
    isRejectedCachedRequestError,
} from '../../lib/geminiContextCache.js';

// Gemini 2.5 thinking budgets per reasoning effort. By default only `none` and
// `minimal` change anything (thinking off); every other effort keeps the
// model's dynamic thinking, so callers that default to `low` (sys_entity_agent)
// are unaffected. A model's `thinkingBudgetMap` config replaces this map.
// Gemini 3 uses thinkingLevel instead (gemini3ReasoningVisionPlugin.js).
export const GEMINI_25_THINKING_BUDGETS = Object.freeze({
    none: 0,
    minimal: 0,
});
// Gemini 2.5 Pro cannot turn thinking off.
export const GEMINI_25_PRO_MIN_THINKING_BUDGET = 128;

export const GEMINI_RESPONSE_MIME_TYPES = Object.freeze(['application/json', 'text/plain']);

// generationConfig.mediaResolution: how many tokens each image or PDF page
// costs. Gemini 3 reads a PDF page at 560 tokens by default (low 280, high 1120).
export const GEMINI_MEDIA_RESOLUTIONS = Object.freeze({
    low: 'MEDIA_RESOLUTION_LOW',
    medium: 'MEDIA_RESOLUTION_MEDIUM',
    high: 'MEDIA_RESOLUTION_HIGH',
});

const endpointModelId = (url) => {
    const match = typeof url === 'string' && url.match(/\/models\/([^/:?]+)/);
    return match ? match[1] : '';
};

const mergeResults = (data) => {
    let output = '';
    let safetyRatings = [];
    const RESPONSE_BLOCKED = 'The response was blocked because the input or response potentially violates policies. Try rephrasing the prompt or adjusting the parameter settings.';

    for (let chunk of data) {
        const { promptfeedback } = chunk;
        if (promptfeedback) {
            const { blockReason } = promptfeedback;
            if (blockReason) {
                logger.warn(`Response blocked due to prompt feedback: ${blockReason}`);
                return {mergedResult: RESPONSE_BLOCKED, safetyRatings: safetyRatings};
            }
        }

        const { candidates } = chunk;
        if (!candidates || !candidates.length) {
            continue;
        }

        // If it was blocked, return the blocked message
        if (candidates[0].safetyRatings?.some(rating => rating.blocked)) {
            safetyRatings = candidates[0].safetyRatings;
            logger.warn(`Response blocked due to safety ratings: ${JSON.stringify(safetyRatings, null, 2)}`);
            return {mergedResult: RESPONSE_BLOCKED, safetyRatings: safetyRatings};
        }

        // Append the content of the first part of the first candidate to the output
        const message = candidates[0].content.parts[0].text;
        output += message;
    }

    return {mergedResult: output || null, safetyRatings: safetyRatings};
};

class Gemini15ChatPlugin extends ModelPlugin {
    constructor(pathway, model) {
        super(pathway, model);
    }

    // This code converts either OpenAI or PaLM messages to the Gemini messages format
    convertMessagesToGemini(messages) {
        let modifiedMessages = [];
        let systemParts = [];
        let lastAuthor = '';

        // Check if the messages are already in the Gemini format
        if (messages[0] && Object.prototype.hasOwnProperty.call(messages[0], 'parts')) {
            modifiedMessages = messages;
        } else {
            messages.forEach(message => {
                const { role, author, content } = message;
        
                if (role === 'system') {
                    if (Array.isArray(content)) {
                        content.forEach(item => systemParts.push({ text: item }));
                    } else {
                        systemParts.push({ text: content });
                    }
                    return;
                }
        
                // Aggregate consecutive author messages, appending the content
                if ((role === lastAuthor || author === lastAuthor) && modifiedMessages.length > 0) {
                    modifiedMessages[modifiedMessages.length - 1].parts.push({ text: content });
                }

                // Handle tool result messages
                else if (role === 'tool') {
                    // Convert OpenAI tool result format to Gemini format
                    // OpenAI: { role: 'tool', tool_call_id: '...', content: '...' }
                    // Gemini: { role: 'function', parts: [{ functionResponse: { name: '...', response: { content: '...' } } }] }
                    const toolCallId = message.tool_call_id || message.toolCallId;
                    const toolName = toolCallId ? toolCallId.split('_')[0] : 'unknown_tool';
                    
                    // Convert content array to string if needed (Gemini expects string content)
                    let toolContent = content;
                    if (Array.isArray(content)) {
                        toolContent = content
                            .map(item => typeof item === 'string' ? item : 
                                (typeof item === 'object' && item?.text) ? item.text : 
                                JSON.stringify(item))
                            .join('\n');
                    }
                    
                    modifiedMessages.push({
                        role: 'function',
                        parts: [{
                            functionResponse: {
                                name: toolName,
                                response: {
                                    content: toolContent
                                }
                            }
                        }]
                    });
                    lastAuthor = 'function';
                }
                // Push messages that are role: 'user' or 'assistant', changing 'assistant' to 'model'
                else if (role === 'user' || role === 'assistant' || author) {
                    modifiedMessages.push({
                        role: author || role,
                        parts: [{ text: content }],
                    });
                    lastAuthor = author || role;
                }
            });
        }
    
        // Gemini accepts consecutive user/model/function contents. Removing a
        // turn to force odd parity drops the user's request on tool continuations.

        const system = { role: 'user', parts: systemParts };

        return {
            modifiedMessages,
            system,
        };
    }

    // Set up parameters specific to the Gemini API
    getRequestParameters(text, parameters, prompt, cortexRequest) {
        const { modelPromptText, modelPromptMessages, tokenLength } = this.getCompiledPrompt(text, parameters, prompt);
        const { geminiSafetySettings, geminiTools, max_tokens } = cortexRequest ? cortexRequest.pathway : {};

        // Define the model's max token length
        const modelTargetTokenLength = this.getModelMaxPromptTokens();
    
        const geminiMessages = this.convertMessagesToGemini(modelPromptMessages || [{ "role": "user", "parts": [{ "text": modelPromptText }]}]);
        
        let requestMessages = geminiMessages.modifiedMessages;
        let system = geminiMessages.system;

        // Check if the token length exceeds the model's max token length
        if (tokenLength > modelTargetTokenLength) {
            // Remove older messages until the token length is within the model's limit
            requestMessages = this.truncateMessagesToTargetLength(requestMessages, modelTargetTokenLength);
        }
        
        if (max_tokens < 0) {
            throw new Error(`Prompt is too long to successfully call the model at ${tokenLength} tokens.  The model will not be called.`);
        }
    
        const requestParameters = {
            contents: requestMessages,
            generationConfig: {
                temperature: this.temperature || 0.7,
                maxOutputTokens: max_tokens || this.getModelMaxReturnTokens(),
                topP: parameters.topP || 0.95,
                topK: parameters.topK || 40,
            },
            ...(geminiSafetySettings ? {safetySettings: geminiSafetySettings} : {}),
            ...(system ? {systemInstruction: system} : {}),
            ...(geminiTools ? {tools: geminiTools} : {})
        };

        const thinkingBudget = this.getGemini25ThinkingBudget(parameters, cortexRequest);
        if (thinkingBudget !== null) {
            requestParameters.generationConfig.thinkingConfig = { thinkingBudget };
        }

        const responseMimeType = this.getResponseMimeType(parameters);
        if (responseMimeType) {
            requestParameters.generationConfig.responseMimeType = responseMimeType;
        }

        const mediaResolution = this.getMediaResolution(parameters);
        if (mediaResolution) {
            requestParameters.generationConfig.mediaResolution = mediaResolution;
        }
    
        return requestParameters;
    }

    // The Vertex model id this plugin calls, e.g. "gemini-2.5-flash".
    getEndpointModelId(cortexRequest) {
        return endpointModelId(cortexRequest?.selectedEndpoint?.url)
            || endpointModelId(this.model?.endpoints?.[0]?.url)
            || endpointModelId(this.model?.url);
    }

    // Gemini 2.5 text models take generationConfig.thinkingConfig.thinkingBudget.
    // Image models and Gemini 3 (thinkingLevel) override or fail this check.
    usesGemini25ThinkingBudget(cortexRequest) {
        const modelId = this.getEndpointModelId(cortexRequest);
        return /^gemini-2\.5-/.test(modelId) && !/image|tts|audio|live/.test(modelId);
    }

    // Maps reasoningEffort to a thinking budget. Returns null (leave the
    // model's dynamic thinking unchanged) when no effort is given, the effort
    // has no budget, or this is not a Gemini 2.5 text model.
    getGemini25ThinkingBudget(parameters, cortexRequest) {
        if (!this.usesGemini25ThinkingBudget(cortexRequest)) return null;
        const requested = parameters?.reasoningEffort ?? this.promptParameters?.reasoningEffort ?? cortexRequest?.pathway?.reasoningEffort;
        if (requested === undefined || requested === null || String(requested).trim() === '') return null;
        const effort = String(requested).trim().toLowerCase();

        const configured = this.model?.thinkingBudgetMap;
        const budgets = configured || GEMINI_25_THINKING_BUDGETS;
        // A configured map resolves familiar levels to its nearest lower entry;
        // the default map only answers its own exact keys.
        const level = configured
            ? resolveReasoningEffort({ budgetTokensMap: configured, reasoningEffortMap: this.model?.reasoningEffortMap }, effort)
            : (Object.hasOwn(GEMINI_25_THINKING_BUDGETS, effort) ? effort : null);
        if (!level) return null;
        const budget = Number(budgets[level] ?? (level === 'none' ? 0 : NaN));
        if (!Number.isFinite(budget) || budget < 0) return null;

        if (/^gemini-2\.5-pro/.test(this.getEndpointModelId(cortexRequest))) {
            return Math.max(Math.floor(budget), GEMINI_25_PRO_MIN_THINKING_BUDGET);
        }
        return Math.floor(budget);
    }

    // Accepts low/medium/high or the full MEDIA_RESOLUTION_* names, any case.
    getMediaResolution(parameters) {
        const value = typeof parameters?.mediaResolution === 'string' ? parameters.mediaResolution.trim().toLowerCase() : '';
        const level = value.startsWith('media_resolution_') ? value.slice('media_resolution_'.length) : value;
        return Object.hasOwn(GEMINI_MEDIA_RESOLUTIONS, level) ? GEMINI_MEDIA_RESOLUTIONS[level] : null;
    }

    getResponseMimeType(parameters) {
        const value = typeof parameters?.responseMimeType === 'string' ? parameters.responseMimeType.trim().toLowerCase() : '';
        return GEMINI_RESPONSE_MIME_TYPES.includes(value) ? value : null;
    }

    // Explicit context caching is offered on the Gemini 1.5/2.5 chat and vision
    // plugins and on the Gemini 3 reasoning vision plugin. Image plugins opt out.
    supportsExplicitContextCache() {
        return true;
    }

    // Parse the response from the new Chat API
    parseResponse(data) {
        this.noteContextCacheResponse(data);

        // Handle CortexResponse objects by returning them as-is
        if (data && typeof data === 'object' && data.constructor && data.constructor.name === 'CortexResponse') {
            return data;
        }

        // If data is not an array, return it directly
        let dataToMerge = [];
        if (data && data.contents && Array.isArray(data.contents)) {
            dataToMerge = data.contents;
        } else if (data && data.candidates && Array.isArray(data.candidates)) {
            const { content, finishReason, safetyRatings } = data.candidates[0];
            if (finishReason === 'STOP' || finishReason === 'MAX_TOKENS') {
                return content?.parts?.[0]?.text ?? '';
            } else if (finishReason === 'MALFORMED_FUNCTION_CALL') {
                // Model attempted a function call but generated invalid JSON
                // Return any partial text content if available, otherwise return an error message
                const textContent = content?.parts?.[0]?.text;
                if (textContent) {
                    logger.warn(`Gemini returned MALFORMED_FUNCTION_CALL but had text content, returning text`);
                    return textContent;
                }
                logger.warn(`Gemini returned MALFORMED_FUNCTION_CALL with no text content`);
                return 'I encountered an issue processing that request. Please try rephrasing your question.';
            } else if (finishReason === 'UNEXPECTED_TOOL_CALL') {
                const textContent = content?.parts?.find(part => part?.text)?.text;
                const finishMessage = data.candidates[0].finishMessage || 'Model tried to call an undeclared function';
                logger.warn(`Gemini returned UNEXPECTED_TOOL_CALL: ${finishMessage}`);
                return textContent || 'I encountered an issue processing that request. Please try rephrasing your question.';
            } else {
                const returnString = `Response was not completed.  Finish reason: ${finishReason}, Safety ratings: ${JSON.stringify(safetyRatings, null, 2)}`;
                throw new Error(returnString);
            }
        } else if (Array.isArray(data)) {
            dataToMerge = data;
        } else {
            return data;
        }

        return mergeResults(dataToMerge).mergedResult || null;
    
    }

    // Execute the request to the new Chat API
    async execute(text, parameters, prompt, cortexRequest) {
        const requestParameters = this.getRequestParameters(text, parameters, prompt, cortexRequest);
        const { stream } = parameters;

        cortexRequest.data = { ...(cortexRequest.data || {}), ...requestParameters };
        cortexRequest.params = {}; // query params
        cortexRequest.stream = stream;
        cortexRequest.urlSuffix = cortexRequest.stream ? ':streamGenerateContent?alt=sse' : ':generateContent';

        const gcpAuthTokenHelper = this.config.get('gcpAuthTokenHelper');
        const authToken = await gcpAuthTokenHelper.getAccessToken();
        cortexRequest.auth.Authorization = `Bearer ${authToken}`;

        if ((isContextCacheRequested(parameters?.contextCache) || (this.pathwayName === 'sys_entity_agent' && parameters.contextCache !== false)) && this.supportsExplicitContextCache()) {
            return this.executeWithContextCache(cortexRequest, authToken);
        }

        return this.executeRequest(cortexRequest);
    }

    // Sends the stable prefix as a Vertex cachedContents resource and the
    // remaining turns in the request. A cache miss starts the creation in the
    // background and sends this request uncached; nothing waits for a cache.
    // Falls back to the uncached request on any cache problem.
    async executeWithContextCache(cortexRequest, authToken) {
        const contextCache = this.geminiContextCache || defaultGeminiContextCache;
        const uncachedData = { ...cortexRequest.data };
        const endpointUrl = cortexRequest.selectedEndpoint?.url;
        const target = parseVertexModelEndpoint(endpointUrl);
        const split = target ? splitCacheablePrefix(uncachedData, { agent: this.pathwayName === 'sys_entity_agent' }) : null;
        if (!split) {
            logger.debug(`[gemini context cache] request shape is not cacheable; sending uncached`);
            return this.executeRequest(cortexRequest);
        }

        const cache = contextCache.acquire({
            target,
            systemInstruction: uncachedData.systemInstruction,
            prefix: split.prefix,
            tools: uncachedData.tools,
            toolConfig: uncachedData.toolConfig,
            authToken,
            variant: uncachedData.generationConfig?.mediaResolution || '',
        });
        if (!cache) {
            return this.executeRequest(cortexRequest);
        }

        cortexRequest.data = buildCachedGenerateBody(uncachedData, split.rest, cache.name);
        // A retry on another endpoint (region) cannot read this cache.
        cortexRequest.initCallback = (request) => {
            if (request.selectedEndpoint?.url !== endpointUrl) {
                request.data = { ...uncachedData };
                this.contextCacheLog = null;
            }
        };
        this.contextCacheLog = { status: 'reused', name: cache.name, logged: false };

        try {
            const result = await this.executeRequest(cortexRequest);
            if (!cortexRequest.stream) {
                this.logContextCacheUsage(result?.usage || this.contextCacheLog?.lastUsage);
            }
            return result;
        } catch (error) {
            const missing = isMissingCachedContentError(error);
            if (!missing && !isRejectedCachedRequestError(error)) {
                throw error;
            }
            if (missing) {
                contextCache.drop(cache.key, cache.name);
            } else {
                contextCache.markUncacheable(cache.key, `cached request rejected: ${String(error?.message || error).slice(0, 300)}`);
            }
            logger.warn(`[gemini context cache] cached request failed (${missing ? 'cache missing' : 'rejected'}); retrying once uncached`);
            this.contextCacheLog = null;
            cortexRequest.initCallback = () => {};
            cortexRequest.data = { ...uncachedData };
            return this.executeRequest(cortexRequest);
        }
    }

    // One info line per cached request with the cached token count Vertex
    // reports. Creation is logged by the cache when it finishes.
    logContextCacheUsage(usageMetadata) {
        const pending = this.contextCacheLog;
        if (!pending || pending.logged) return;
        pending.logged = true;
        const cachedTokens = usageMetadata?.cachedContentTokenCount;
        const promptTokens = usageMetadata?.promptTokenCount;
        logger.info(`[gemini context cache] ${pending.status} ${pending.name}` +
            `${cachedTokens !== undefined ? ` cachedContentTokenCount=${cachedTokens}` : ''}` +
            `${promptTokens !== undefined ? ` promptTokenCount=${promptTokens}` : ''}`);
    }

    // Non-streaming responses carry usageMetadata on the response body.
    noteContextCacheResponse(data) {
        if (this.contextCacheLog && data && !Array.isArray(data) && data.usageMetadata) {
            this.contextCacheLog.lastUsage = data.usageMetadata;
        }
    }

    // Streaming responses carry usageMetadata on their final event.
    noteContextCacheStreamEvent(eventData) {
        if (!this.contextCacheLog || this.contextCacheLog.logged || !eventData) return;
        if (eventData.usageMetadata) this.contextCacheLog.lastUsage = eventData.usageMetadata;
        if (eventData.candidates?.[0]?.finishReason) {
            this.logContextCacheUsage(this.contextCacheLog.lastUsage);
        }
    }

    processStreamEvent(event, requestProgress) {
        const eventData = JSON.parse(event.data);
        this.noteContextCacheStreamEvent(eventData);
        
        // Initialize requestProgress if needed
        requestProgress = requestProgress || {};
        requestProgress.data = requestProgress.data || null;
        
        // Create a helper function to generate message chunks
        const createChunk = (delta) => ({
            id: eventData.responseId || `chatcmpl-${Date.now()}`,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model: this.modelName,
            choices: [{
                index: 0,
                delta,
                finish_reason: null
            }]
        });

        // Handle content chunks - do this first before handling any finish conditions
        if (eventData.candidates?.[0]?.content?.parts?.[0]?.text) {
            if (!requestProgress.started) {
                // First chunk - send role
                requestProgress.data = JSON.stringify(createChunk({ role: "assistant" }));
                requestProgress.started = true;
                
                // Immediately follow up with the first content chunk
                requestProgress.data = JSON.stringify(createChunk({ 
                    content: eventData.candidates[0].content.parts[0].text 
                }));
            } else {
                // Send content chunk
                requestProgress.data = JSON.stringify(createChunk({ 
                    content: eventData.candidates[0].content.parts[0].text 
                }));
            }

            // If this message also has STOP, mark it for completion but don't overwrite the content
            if (eventData.candidates[0].finishReason === "STOP") {
                // Send the content first
                requestProgress.data = JSON.stringify(createChunk({ 
                    content: eventData.candidates[0].content.parts[0].text
                }));
                requestProgress.progress = 1;
            }
        } else if (eventData.candidates?.[0]?.finishReason === "STOP") {
            // Only send DONE if there was no content in this message
            requestProgress.data = '[DONE]';
            requestProgress.progress = 1;
        } else if (eventData.candidates?.[0]?.finishReason === "MALFORMED_FUNCTION_CALL") {
            // Model attempted a function call but generated invalid JSON
            logger.warn(`Gemini streaming returned MALFORMED_FUNCTION_CALL`);
            requestProgress.data = JSON.stringify(createChunk({
                content: '\n\nI encountered an issue processing that request. Please try rephrasing your question.'
            }));
            requestProgress.progress = 1;
        }

        // Handle safety blocks
        if (eventData.candidates?.[0]?.safetyRatings?.some(rating => rating.blocked)) {
            requestProgress.data = JSON.stringify({
                id: eventData.responseId || `chatcmpl-${Date.now()}`,
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: this.modelName,
                choices: [{
                    index: 0,
                    delta: { content: "\n\n*** Response blocked due to safety ratings ***" },
                    finish_reason: "content_filter"
                }]
            });
            requestProgress.progress = 1;
            return requestProgress;
        }

        // Handle prompt feedback blocks
        if (eventData.promptFeedback?.blockReason) {
            requestProgress.data = JSON.stringify({
                id: eventData.responseId || `chatcmpl-${Date.now()}`,
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: this.modelName,
                choices: [{
                    index: 0,
                    delta: { content: `\n\n*** Response blocked: ${eventData.promptFeedback.blockReason} ***` },
                    finish_reason: "content_filter"
                }]
            });
            requestProgress.progress = 1;
            return requestProgress;
        }

        return requestProgress;
    }

    // Override the logging function to display the messages and responses
    logRequestData(data, responseData, prompt) {
        const messages = data && data.contents;
        
        if (messages && messages.length > 1) {
            logger.info(`[chat request contains ${messages.length} messages]`);
            let totalLength = 0;
            let totalUnits;
            messages.forEach((message, index) => {
                const messageContent = message.parts.reduce((acc, part) => {
                    if (part.text) {
                        return acc + part.text;
                    } else if (part.inlineData) {
                        return acc + '* base64 data truncated for log *';
                    } else if (part.fileData) {
                        return acc + part.fileData.fileUri;
                    } else if (part.functionCall || part.functionResponse) {
                        return acc + JSON.stringify(part.functionCall || part.functionResponse);
                    }
                    return acc;
                } , '');
                const { length, units } = this.getLength(messageContent);
                totalLength += length;
                totalUnits = units;
            });
            logger.info(`[chat request contained ${totalLength} ${totalUnits}]`);
        } else if (messages && messages.length === 1) {
            const messageContent = messages[0].parts.reduce((acc, part) => {
                if (part.text) {
                    return acc + part.text;
                } else if (part.inlineData) {
                    return acc + '* base64 data truncated for log *';
                } else if (part.fileData) {
                    return acc + part.fileData.fileUri;
                    } else if (part.functionCall || part.functionResponse) {
                        return acc + JSON.stringify(part.functionCall || part.functionResponse);
                }
                return acc;
            } , '');
            const { length, units } = this.getLength(messageContent);
            logger.info(`[request sent containing ${length} ${units}]`);
        }

        // check if responseData is an array or string
        if (typeof responseData === 'string') {
            const { length, units } = this.getLength(responseData);
            logger.info(`[response received containing ${length} ${units}]`);
        } else if (Array.isArray(responseData)) {
            const { mergedResult, safetyRatings } = mergeResults(responseData);
            if (safetyRatings?.length) {
                logger.warn(`response was blocked because the input or response potentially violates policies`);
            }
            const { length, units } = this.getLength(mergedResult);
            logger.info(`[response received containing ${length} ${units}]`);
        } else {
            logger.info(`[response received as an SSE stream]`);
        }

        if (prompt && prompt.debugInfo) {
            prompt.debugInfo += `\n${JSON.stringify(data)}`;
        }
    }

}

export default Gemini15ChatPlugin;
