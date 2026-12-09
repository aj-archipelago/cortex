import logger from '../lib/logger.js';
import { createHash } from 'node:crypto';
import { requestState } from './requestState.js';
import { publishRequestProgress } from '../lib/redisSubscription.js';

const pendingMessages = new Map();

// Receipts live only as long as the owning request. Keep them across queue drains
// so a lost reply can be retried without injecting the same instruction twice.
export function acceptUserMessage(requestId, message, messageId) {
    const owner = requestState[requestId];
    if (!owner?.acceptsUserMessages || owner.canceled || !message) return false;
    if (!messageId) return queueLocalMessage(requestId, message);
    if (typeof messageId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(messageId)) return false;
    const receipts = owner.followUpReceipts ||= new Map();
    const digest = createHash('sha256').update(message).digest('hex');
    if (receipts.has(messageId)) return receipts.get(messageId) === digest;
    if (receipts.size >= 1024) return false;
    receipts.set(messageId, digest);
    return queueLocalMessage(requestId, message, messageId);
}

/**
 * Add a message to the local in-memory queue directly (bypasses Redis).
 * Exported for unit testing and for the Redis subscriber.
 */
export function queueLocalMessage(requestId, message, messageId) {
    if (!requestId || !message) return false;

    if (!pendingMessages.has(requestId)) {
        pendingMessages.set(requestId, []);
    }

    const timestamp = Date.now();

    pendingMessages.get(requestId).push({
        message,
        timestamp,
    });

    logger.info(`Queued user message for request ${requestId} (queue size: ${pendingMessages.get(requestId).length})`);

    // Emit a synthetic toolMessage on the request's progress stream so the
    // client can render the injected message inline without optimistic insertion.
    publishRequestProgress({
        requestId,
        progress: 0.5,
        data: JSON.stringify(""),
        info: JSON.stringify({
            toolMessage: {
                type: 'start',
                callId: `inject-${messageId || timestamp}`,
                icon: '💬',
                userMessage: message,
                presentation: 'inline_user',
            }
        }),
    });

    return true;
}

/**
 * Drain all pending messages for a request (returns and removes them).
 * Called by the agent loop before each model call.
 * @param {string} requestId
 * @returns {Array<{ message: string, timestamp: number }>}
 */
export function drainPendingMessages(requestId) {
    if (!requestId || !pendingMessages.has(requestId)) return [];

    const messages = pendingMessages.get(requestId);
    pendingMessages.delete(requestId);

    if (messages.length > 0) {
        logger.info(`Drained ${messages.length} pending user message(s) for request ${requestId}`);
    }
    return messages;
}

/**
 * Check if any messages are pending (non-destructive).
 * @param {string} requestId
 * @returns {boolean}
 */
export function hasPendingMessages(requestId) {
    if (!requestId) return false;
    const queue = pendingMessages.get(requestId);
    return queue != null && queue.length > 0;
}

/**
 * Clean up pending messages for a completed/canceled request.
 * @param {string} requestId
 */
export function clearPendingMessages(requestId) {
    pendingMessages.delete(requestId);
    if (requestState[requestId]) requestState[requestId].acceptsUserMessages = false;
}
