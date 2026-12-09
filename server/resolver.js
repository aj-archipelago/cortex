import { armRequestDeadline, clearRequestDeadline, cancelLocalRequest } from './requestCancellation.js';
import { publishRequestCancellation } from '../lib/redisSubscription.js';
import { getStorageGrant, verifyStorageGrant, withStorageGrant } from '../helper-apps/cortex-file-handler/src/security/storageGrant.js';
import { fulfillWithTimeout } from '../lib/promiser.js';
import { PathwayResolver } from './pathwayResolver.js';
import CortexResponse from '../lib/cortexResponse.js';
import logger, { withRequestLoggingDisabled } from '../lib/logger.js';
import { sanitizeBase64 } from '../lib/util.js';
import { recordClientToolHeartbeat, resolveClientToolCallback, queueUserMessage } from './clientToolCallbacks.js';
import { withAssistantExecutionUser } from '../lib/assistantExecution.js';
import { requestState, retainRequest } from './requestState.js';
import { bindRequestCancellation } from './requestCancellation.js';
import { createHash } from 'node:crypto';

/** GraphQL declares pathway errors/warnings as [String]; coerce any accumulated values. */
function coerceGraphqlStringList(values) {
    if (!Array.isArray(values)) return [];
    return values.map((item) => {
        if (item == null) return '';
        if (typeof item === 'string') return item;
        if (item instanceof Error) return item.message || String(item);
        if (typeof item === 'object') {
            try {
                return JSON.stringify(item);
            } catch {
                return String(item);
            }
        }
        return String(item);
    });
}

// This resolver uses standard parameters required by Apollo server:
// (parent, args, contextValue, info)
const rootResolver = async (parent, args, contextValue, info) => {
    const { config, pathway } = contextValue;
    const { temperature, enableGraphqlCache } = pathway;

    // Turn on graphql caching if enableGraphqlCache true and temperature is 0
    if (enableGraphqlCache && temperature == 0 && !contextValue.req?.headers?.['x-cfh-grant'] && !getStorageGrant()) {
        info.cacheControl.setCacheHint({ maxAge: 60 * 60 * 24, scope: 'PUBLIC' });
    }

    const incomingGrant = contextValue.req?.headers?.['x-cfh-grant'];
    const inheritedGrant = getStorageGrant();
    const storageGrant = inheritedGrant || (incomingGrant ? { token: incomingGrant, claims: verifyStorageGrant(incomingGrant) } : null);
    const pathwayResolver = withStorageGrant(storageGrant, () => new PathwayResolver({ config, pathway, args }));
    contextValue.pathwayResolver = pathwayResolver;
    const release = retainRequest(pathwayResolver.requestId, pathwayResolver.rootRequestId);
    const executionState = requestState[pathwayResolver.requestId];
    try {
        armRequestDeadline(pathwayResolver.requestId, contextValue.req?.headers?.['x-cortex-deadline']);
    } catch (error) {
        release();
        throw error;
    }
    // An async/streaming GraphQL response only returns a subscription ID. Its
    // normal HTTP completion is not the lifetime of the background execution.
    const unbind = bindRequestCancellation({ ...contextValue, requestId: pathwayResolver.requestId });
    if (args.async || args.stream) contextValue.res?.once?.('finish', unbind);
    const isAgent = pathway.name === 'sys_entity_agent';
    const startedAt = Date.now();
    const attribution = isAgent ? {
        requestId: pathwayResolver.requestId, rootRequestId: args.rootRequestId || pathwayResolver.requestId,
        entityId: args.entityId, stream: Boolean(args.stream),
        principal: storageGrant?.claims?.sub ? createHash('sha256').update(`user:${storageGrant.claims.sub}`).digest('hex') : 'unsigned',
        client: String(contextValue.req?.headers?.['x-cortex-client'] || '').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 80),
        appletId: /^[a-f0-9]{24}$/i.test(contextValue.req?.headers?.['x-cortex-applet-id'] || '')
            ? contextValue.req.headers['x-cortex-applet-id'] : undefined,
    } : null;
    if (isAgent) logger.info(JSON.stringify({ event: 'agent_request_start', ...attribution }));

    // Execute the request with timeout
    let result = null;

    try {
        const executionUser = storageGrant?.claims?.sub || args.fileAccessPlan?.find?.(target => target.userContextId)?.userContextId || (['sys_assistant_artifact', 'sys_colleague_watch'].includes(pathway.name) ? args.userId : null);
        // The execution promise, not its timeout wrapper or HTTP response, owns
        // the state. A timed-out provider may still be unwinding cancellation.
        const execWithTimeout = () => withStorageGrant(storageGrant, () => withAssistantExecutionUser(executionUser, () => fulfillWithTimeout(
            Promise.resolve().then(() => pathway.resolver(parent, args, contextValue, info)).finally(release), pathway.timeout,
            () => cancelLocalRequest(pathwayResolver.rootRequestId || pathwayResolver.requestId))));
        if (pathway.requestLoggingDisabled === true) {
            result = await withRequestLoggingDisabled(() => execWithTimeout());
        } else {
            result = await execWithTimeout();
        }
    } catch (error) {
        pathwayResolver.logError(error);
        if (isAgent && !pathwayResolver.rootRequestId && (error.status === 429 || error.status === 503)) {
            pathwayResolver.tool = JSON.stringify({ admissionError: {
                status: error.status, code: error.code, retryAfter: error.retryAfterSeconds,
            } });
        }
        result = error.message || error.toString();
    } finally {
        if (!args.async && !args.stream) unbind();
        if (isAgent) logger.info(JSON.stringify({ event: 'agent_request_return', ...attribution,
            durationMs: Date.now() - startedAt, canceled: Boolean(executionState.canceled) }));
    }

    if (!args.async && !args.stream) clearRequestDeadline(pathwayResolver.requestId);

    if (result instanceof CortexResponse) {
        // Use the smart mergeResultData method that handles CortexResponse objects
        pathwayResolver.pathwayResultData = pathwayResolver.mergeResultData(result);
        result = result.output_text;
    }

    let resultData = pathwayResolver.pathwayResultData ? JSON.stringify(pathwayResolver.pathwayResultData) : null;
    
    const { warnings, errors, previousResult, savedContextId, tool } = pathwayResolver;    
    
    // Add request parameters back as debug - sanitize base64 data before returning
    const debug = pathwayResolver.prompts.map(prompt => {
        if (!prompt.debugInfo) return '';
        try {
            // Try to parse entire debugInfo as JSON first (for single JSON object)
            try {
                const parsed = JSON.parse(prompt.debugInfo);
                return JSON.stringify(sanitizeBase64(parsed));
            } catch (e) {
                // Not a single JSON object, try line-by-line
                const lines = prompt.debugInfo.split('\n');
                return lines.map(line => {
                    const trimmed = line.trim();
                    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
                        try {
                            const parsed = JSON.parse(line);
                            return JSON.stringify(sanitizeBase64(parsed));
                        } catch (e) {
                            // Not valid JSON on this line, return as-is
                            return line;
                        }
                    }
                    return line;
                }).join('\n');
            }
        } catch (e) {
            // If sanitization fails, return original
            return prompt.debugInfo;
        }
    }).join('\n').trim();
    
    return { 
        debug, 
        result, 
        resultData,
        warnings: coerceGraphqlStringList(warnings),
        errors: coerceGraphqlStringList(errors),
        previousResult, 
        tool, 
        contextId: savedContextId 
    }
}

// This resolver is used by the root resolver to process the request
const resolver = async (parent, args, contextValue, _info) => {
    const { pathwayResolver } = contextValue;
    return await pathwayResolver.resolve(args);
}

const cancelRequestResolver = async (parent, args, contextValue, _info) => {
    const { requestId } = args;
    const { requestState } = contextValue;
    cancelLocalRequest(requestId, requestState);
    await publishRequestCancellation(requestId);
    return true
}

const submitClientToolResultResolver = async (parent, args, contextValue, _info) => {
    const { requestId, toolCallbackId, result, success, executionId } = args;
    
    logger.info(`Received client tool result submission: requestId=${requestId}, toolCallbackId=${toolCallbackId}, success=${success}`);
    
    try {
        // Parse the result if it's a string
        let parsedResult = result;
        try {
            parsedResult = JSON.parse(result);
        } catch (e) {
            // If parsing fails, use the string as-is
        }
        
        // Resolve the waiting callback (now async, publishes to Redis if available)
        const resolved = await resolveClientToolCallback(toolCallbackId, {
            success,
            data: parsedResult,
            error: !success ? (parsedResult?.error || 'Tool execution failed') : null
        }, requestId, executionId);
        
        if (!resolved) {
            logger.warn(`Failed to publish/resolve callback for toolCallbackId: ${toolCallbackId}`);
            return false;
        }
        
        logger.info(`Successfully published/resolved client tool callback: ${toolCallbackId}`);
        return true;
    } catch (error) {
        logger.error(`Error in submitClientToolResultResolver: ${error.message}`);
        return false;
    }
}

const clientToolHeartbeatResolver = async (parent, args, contextValue, _info) => {
    const { requestId, toolCallbackId, executionId } = args;

    try {
        return await recordClientToolHeartbeat(toolCallbackId, requestId, executionId);
    } catch (error) {
        logger.debug(`Error recording client tool heartbeat: ${error.message}`);
        return false;
    }
}

const injectAgentMessageResolver = async (parent, args, contextValue, _info) => {
    const { requestId, message, messageId } = args;

    // No requestState check — with Redis pub/sub, the request may be on
    // a different instance. The message is published to all instances and
    // only the one owning the requestId will queue it locally.
    return queueUserMessage(requestId, message, messageId || undefined);
};

export {
    resolver, rootResolver, cancelRequestResolver, submitClientToolResultResolver, clientToolHeartbeatResolver, injectAgentMessageResolver
};
