// clientToolCallbacks.js
// Storage and management for pending client-side tool callbacks

import logger from '../lib/logger.js';
import { createHash, randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { acceptUserMessage } from './pendingUserMessages.js';
import { config } from '../config.js';
import { registerAbortRequest } from './requestState.js';

// Map to store pending client tool callbacks
// Key: toolCallbackId, Value: { resolve, reject, timeout, requestId, lastHeartbeatAt }
const pendingCallbacks = new Map();
// Bounded receipts retain hashes, never client payloads or screenshots.
const receipts = new Map();
const acknowledgements = new Map();
const RECEIPT_TTL_MS = 300000;
const ACK_TIMEOUT_MS = 2500;
const MAX_RECEIPTS = 2048;
const ackChannel = 'clientToolAcknowledgements';
const resultHash = result => createHash('sha256').update(JSON.stringify(result)).digest('hex');
function pruneReceipts() {
    for (const [id, receipt] of receipts) {
        if (receipt.expiresAt <= Date.now()) receipts.delete(id);
    }
    while (receipts.size >= MAX_RECEIPTS) receipts.delete(receipts.keys().next().value);
}

async function handleMessage(channel, message) {
    try {
        const data = JSON.parse(message);
        if (channel === ackChannel) {
            acknowledgements.get(data.ackId)?.(data.accepted === true);
            return;
        }
        if (channel === 'pendingUserMessages' || channel === 'agentFollowUps') {
            const accepted = acceptUserMessage(data.requestId, data.userMessage, data.messageId);
            if (accepted && data.ackId) {
                await publisherClient.publish(ackChannel, JSON.stringify({ ackId: data.ackId, accepted }));
            }
            return;
        }
        const { toolCallbackId, requestId, executionId, ackId } = data;
        const accepted = channel === clientToolCallbackChannel
            ? (data.rejection ? rejectClientToolCallbackLocal(toolCallbackId, new Error(data.rejection))
                : resolveClientToolCallbackLocal(toolCallbackId, data.result, requestId, executionId))
            : channel === clientToolHeartbeatChannel
                ? recordClientToolHeartbeatLocal(toolCallbackId, requestId, executionId)
                : false;
        // Only an owning callback or matching receipt acknowledges acceptance.
        if (ackId && accepted && publisherClient) {
            await publisherClient.publish(ackChannel, JSON.stringify({ ackId, accepted: true }));
        }
    } catch (error) {
        logger.error(`Error processing client tool message from Redis: ${error.message}`);
    }
}

async function publishAndConfirm(channel, payload) {
    if (!publisherClient || acknowledgements.size >= MAX_RECEIPTS) return false;
    const ackId = randomUUID();
    return new Promise(resolve => {
        const finish = accepted => {
            clearTimeout(timer);
            acknowledgements.delete(ackId);
            resolve(accepted);
        };
        const timer = setTimeout(() => finish(false), ACK_TIMEOUT_MS);
        acknowledgements.set(ackId, finish);
        Promise.resolve().then(() => publisherClient.publish(channel, JSON.stringify({ ...payload, ackId })))
            .catch(() => finish(false));
    });
}


export async function queueUserMessage(requestId, message, messageId = randomUUID()) {
    if (!requestId || !message) return false;
    if (acceptUserMessage(requestId, message, messageId)) return true;
    return publishAndConfirm('agentFollowUps', { requestId, userMessage: message, messageId });
}

// Default timeout for client tool responses (5 minutes)
// Increased from 60s to 5min to accommodate longer operations like CreateWorkspace
const DEFAULT_TIMEOUT = 300000;

// Redis setup for cross-instance communication
const connectionString = config.get('storageConnectionString');
const clientToolCallbackChannel = 'clientToolCallbacks';
const clientToolHeartbeatChannel = 'clientToolCallbackHeartbeats';

const DEFAULT_INITIAL_HEARTBEAT_TIMEOUT = 10000;
const DEFAULT_HEARTBEAT_STALE_TIMEOUT = 15000;
const DEFAULT_HEARTBEAT_CHECK_INTERVAL = 1000;
const CLIENT_TOOL_HEARTBEAT_TIMEOUT_GUIDANCE =
    'Client-side tool heartbeat timed out; the result is unconfirmed, not necessarily failed. Verify the current state before reporting failure, and retry only if safe.';

let subscriptionClient;
let publisherClient;

if (connectionString) {
    logger.info(`Setting up Redis pub/sub for client tool callbacks on channel: ${clientToolCallbackChannel}`);
    
    try {
        subscriptionClient = new Redis(connectionString);
        subscriptionClient.on('error', (error) => {
            logger.error(`Redis subscriptionClient error (clientToolCallbacks): ${error}`);
        });
        
        subscriptionClient.on('connect', () => {
            subscriptionClient.subscribe(clientToolCallbackChannel, clientToolHeartbeatChannel, ackChannel, 'pendingUserMessages', 'agentFollowUps', (error) => {
                if (error) {
                    logger.error(`Error subscribing to Redis client tool channels: ${error}`);
                } else {
                    logger.info(`Subscribed to client tool channels: ${clientToolCallbackChannel}, ${clientToolHeartbeatChannel}`);
                }
            });
        });
        
        subscriptionClient.on('message', handleMessage);
    } catch (error) {
        logger.error(`Redis connection error (clientToolCallbacks): ${error}`);
    }
    
    try {
        publisherClient = new Redis(connectionString);
        publisherClient.on('error', (error) => {
            logger.error(`Redis publisherClient error (clientToolCallbacks): ${error}`);
        });
    } catch (error) {
        logger.error(`Redis connection error (clientToolCallbacks): ${error}`);
    }
} else {
    logger.info('No Redis connection configured. Client tool callbacks will only work on single instance.');
}

/**
 * Register a pending client tool callback
 * @param {string} toolCallbackId - Unique ID for this tool call
 * @param {string} requestId - The request ID for logging/tracking
 * @param {number|object} timeoutOrOptions - Timeout in milliseconds or heartbeat options
 * @returns {Promise} Promise that resolves when client submits the result
 */
function normalizeWaitOptions(timeoutOrOptions) {
    if (typeof timeoutOrOptions === 'number') {
        return {
            maxTimeoutMs: timeoutOrOptions,
            requireHeartbeat: false,
        };
    }

    const options = timeoutOrOptions || {};
    return {
        maxTimeoutMs: options.maxTimeoutMs || DEFAULT_TIMEOUT,
        initialHeartbeatTimeoutMs:
            options.initialHeartbeatTimeoutMs || DEFAULT_INITIAL_HEARTBEAT_TIMEOUT,
        heartbeatStaleMs:
            options.heartbeatStaleMs || DEFAULT_HEARTBEAT_STALE_TIMEOUT,
        checkEveryMs:
            options.checkEveryMs || DEFAULT_HEARTBEAT_CHECK_INTERVAL,
        requireHeartbeat: options.requireHeartbeat !== false,
    };
}

function cleanupCallback(toolCallbackId, callback) {
    clearTimeout(callback.timeout);
    clearInterval(callback.heartbeatInterval);
    pendingCallbacks.delete(toolCallbackId);
    callback.releaseAbort?.();
}

export function waitForClientToolResult(toolCallbackId, requestId, timeoutOrOptions = DEFAULT_TIMEOUT) {
    const options = normalizeWaitOptions(timeoutOrOptions);

    const resultPromise = new Promise((resolve, reject) => {
        const createdAt = Date.now();
        const timeout = setTimeout(() => {
            const callback = pendingCallbacks.get(toolCallbackId);
            logger.error(`Client tool callback timeout for ${toolCallbackId} (requestId: ${requestId})`);
            if (callback) {
                callback.reject(
                    new Error(`Client tool execution timeout after ${options.maxTimeoutMs}ms`)
                );
            }
        }, options.maxTimeoutMs);

        let heartbeatInterval = null;
        if (options.requireHeartbeat) {
            heartbeatInterval = setInterval(() => {
                const callback = pendingCallbacks.get(toolCallbackId);
                if (!callback) return;

                const now = Date.now();
                if (
                    !callback.lastHeartbeatAt &&
                    now - callback.createdAt > options.initialHeartbeatTimeoutMs
                ) {
                    logger.warn(JSON.stringify({
                        event: 'client_tool_heartbeat_timeout', reason: 'not_acknowledged',
                        toolCallbackId, requestId, heartbeatCount: callback.heartbeatCount,
                        elapsedMs: now - callback.createdAt,
                    }));
                    callback.reject(
                        new Error(
                            `CLIENT_TOOL_HEARTBEAT_TIMEOUT: no client heartbeat within ${options.initialHeartbeatTimeoutMs}ms. ${CLIENT_TOOL_HEARTBEAT_TIMEOUT_GUIDANCE}`
                        )
                    );
                    return;
                }

                if (
                    callback.lastHeartbeatAt &&
                    now - callback.lastHeartbeatAt > options.heartbeatStaleMs
                ) {
                    logger.warn(JSON.stringify({
                        event: 'client_tool_heartbeat_timeout', reason: 'stale',
                        toolCallbackId, requestId, heartbeatCount: callback.heartbeatCount,
                        elapsedMs: now - callback.createdAt,
                        lastHeartbeatAgeMs: now - callback.lastHeartbeatAt,
                    }));
                    callback.reject(
                        new Error(
                            `CLIENT_TOOL_HEARTBEAT_TIMEOUT: no client heartbeat for ${options.heartbeatStaleMs}ms. ${CLIENT_TOOL_HEARTBEAT_TIMEOUT_GUIDANCE}`
                        )
                    );
                }
            }, options.checkEveryMs);
        }

        // Store the callback
        pendingCallbacks.set(toolCallbackId, {
            resolve: (result) => {
                const callback = pendingCallbacks.get(toolCallbackId);
                callback && cleanupCallback(toolCallbackId, callback);
                resolve(result);
            },
            reject: (error) => {
                const callback = pendingCallbacks.get(toolCallbackId);
                callback && cleanupCallback(toolCallbackId, callback);
                reject(error);
            },
            timeout,
            heartbeatInterval,
            requestId,
            createdAt,
            lastHeartbeatAt: null,
            heartbeatCount: 0,
        });

        const callback = pendingCallbacks.get(toolCallbackId);
        callback.releaseAbort = registerAbortRequest(requestId, () =>
            rejectClientToolCallbackLocal(toolCallbackId, new Error('Client tool request canceled; result unconfirmed. Check current state before retrying.')));
        if (!pendingCallbacks.has(toolCallbackId)) callback.releaseAbort();

        logger.info(`Registered client tool callback: ${toolCallbackId} (requestId: ${requestId})`);
    });
    // The caller publishes the marker before awaiting the result. Cancellation
    // can reject during that IO; observe it immediately, while preserving the
    // original rejection for the eventual caller.
    resultPromise.catch(() => {});
    return resultPromise;
}

/**
 * Resolve a pending client tool callback locally (internal use)
 * @param {string} toolCallbackId - The tool callback ID
 * @param {object} result - The result from the client
 * @returns {boolean} True if callback was found and resolved
 */
function resolveClientToolCallbackLocal(toolCallbackId, result, requestId, executionId) {
    pruneReceipts();
    const callback = pendingCallbacks.get(toolCallbackId);
    
    if (!callback) {
        const receipt = receipts.get(toolCallbackId);
        return Boolean(receipt && receipt.requestId === requestId
            && receipt.executionId === executionId && receipt.hash === resultHash(result));
    }
    if (requestId && callback.requestId !== requestId) return false;
    if (callback.executionId && callback.executionId !== executionId) return false;
    receipts.set(toolCallbackId, {
        requestId, executionId, hash: resultHash(result), expiresAt: Date.now() + RECEIPT_TTL_MS,
    });

    logger.info(`Resolved client tool callback: ${toolCallbackId} (requestId: ${callback.requestId})`);
    
    // Resolve the promise
    callback.resolve(result);
    
    return true;
}

/**
 * Resolve a pending client tool callback with the result
 * This function publishes to Redis so all instances can attempt to resolve
 * @param {string} toolCallbackId - The tool callback ID
 * @param {object} result - The result from the client
 * @returns {Promise<boolean>} True if callback was published/resolved
 */
export async function resolveClientToolCallback(toolCallbackId, result, requestId, executionId) {
    if (resolveClientToolCallbackLocal(toolCallbackId, result, requestId, executionId)) return true;
    return publishAndConfirm(clientToolCallbackChannel, { toolCallbackId, result, requestId, executionId });
}

/**
 * Reject a pending client tool callback locally (internal use)
 * @param {string} toolCallbackId - The tool callback ID
 * @param {Error} error - The error
 * @returns {boolean} True if callback was found and rejected
 */
function rejectClientToolCallbackLocal(toolCallbackId, error) {
    const callback = pendingCallbacks.get(toolCallbackId);
    
    if (!callback) {
        logger.debug(`No pending callback found for toolCallbackId: ${toolCallbackId} (may be on another instance)`);
        return false;
    }

    logger.info(`Rejected client tool callback: ${toolCallbackId} (requestId: ${callback.requestId})`);
    
    // Reject the promise
    callback.reject(error);
    
    return true;
}

function recordClientToolHeartbeatLocal(toolCallbackId, requestId, executionId) {
    const callback = pendingCallbacks.get(toolCallbackId);

    if (!callback) {
        logger.debug(`No pending callback found for heartbeat toolCallbackId: ${toolCallbackId} (requestId: ${requestId || 'unknown'})`);
        return false;
    }

    if (callback.requestId !== requestId) return false;
    if (callback.executionId && callback.executionId !== executionId) return false;
    if (executionId) callback.executionId = executionId;
    callback.lastHeartbeatAt = Date.now();
    callback.heartbeatCount = (callback.heartbeatCount || 0) + 1;
    return true;
}

export async function recordClientToolHeartbeat(toolCallbackId, requestId, executionId) {
    if (recordClientToolHeartbeatLocal(toolCallbackId, requestId, executionId)) return true;
    return publishAndConfirm(clientToolHeartbeatChannel, { toolCallbackId, requestId, executionId });
}

export function isClientToolAwaitingAcknowledgement(toolCallbackId) {
    const callback = pendingCallbacks.get(toolCallbackId);
    return Boolean(callback && !callback.heartbeatCount);
}

export const __testables = {
    handleMessage,
    setPublisher(client) { publisherClient = client; },
    getReceiptCount() { pruneReceipts(); return receipts.size; },
    getAcknowledgementCount() { return acknowledgements.size; },
};

/**
 * Reject a pending client tool callback with an error
 * This function publishes to Redis so all instances can attempt to reject
 * @param {string} toolCallbackId - The tool callback ID
 * @param {Error} error - The error
 * @returns {Promise<boolean>} True if callback was published/rejected
 */
export async function rejectClientToolCallback(toolCallbackId, error) {
    if (rejectClientToolCallbackLocal(toolCallbackId, error)) return true;
    return publishAndConfirm(clientToolCallbackChannel, { toolCallbackId, rejection: error.message || String(error) });
}

/**
 * Get count of pending callbacks (for monitoring)
 */
export function getPendingCallbackCount() {
    return pendingCallbacks.size;
}

/**
 * Clean up old callbacks (for maintenance)
 */
export function cleanupOldCallbacks(maxAgeMs = 120000) {
    const now = Date.now();
    let cleaned = 0;
    
    for (const [id, callback] of pendingCallbacks.entries()) {
        if (now - callback.createdAt > maxAgeMs) {
            cleanupCallback(id, callback);
            callback.reject(new Error('Callback expired during cleanup'));
            cleaned++;
        }
    }
    
    if (cleaned > 0) {
        logger.info(`Cleaned up ${cleaned} old client tool callbacks`);
    }
    
    return cleaned;
}
