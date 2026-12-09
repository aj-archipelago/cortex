import { requestState, discardPendingRequest, discardPendingChildren } from './requestState.js';

// Do not create requestState entries on instances which do not own the request:
// placeholders would prevent subscription forwarding to its actual owner.
export function cancelLocalRequest(requestId, state = requestState, options = {}) {
    const request = Object.hasOwn(state, requestId) ? state[requestId] : null;
    if (!request) return false;
    request.canceled = true;
    if (options?.reason && !request.cancelReason) {
        request.cancelReason = options.reason;
    }
    if (options?.message && !request.cancelMessage) {
        request.cancelMessage = options.message;
    }
    try { request.abortRequest?.(); } catch { /* canceled flag still stops subsequent work */ }
    completeRequestAdmissions(requestId, state);
    if (state === requestState) {
        discardPendingChildren(requestId);
        discardPendingRequest(requestId);
    }
    return true;
}

export function getRequestCancelReason(requestId, rootRequestId = null, state = requestState) {
    return state[requestId]?.cancelReason
        || (rootRequestId && state[rootRequestId]?.cancelReason)
        || null;
}

export function getRequestCancelMessage(requestId, rootRequestId = null, state = requestState) {
    return state[requestId]?.cancelMessage
        || (rootRequestId && state[rootRequestId]?.cancelMessage)
        || null;
}

export function armRequestDeadline(requestId, value, state = requestState, options = {}) {
    if (value === undefined || value === null) return;
    const deadline = Number(value);
    if (!Number.isSafeInteger(deadline) || deadline <= 0 || deadline > Date.now() + 24 * 3600000) {
        throw new Error('Invalid Cortex request deadline');
    }
    const request = state[requestId] ||= {};
    clearTimeout(request.deadlineTimer);
    request.deadline = deadline;
    const message = options?.timeoutMessage || 'Cortex request deadline exceeded';
    if (deadline <= Date.now()) {
        cancelLocalRequest(requestId, state, { reason: 'timeout', message });
        throw new Error('Cortex request deadline exceeded');
    }
    request.deadlineTimer = setTimeout(() => {
        const canceled = cancelLocalRequest(requestId, state, { reason: 'timeout', message });
        if (canceled) {
            try { options?.onTimeout?.(requestId, message); } catch { /* best-effort terminal notification */ }
        }
    }, deadline - Date.now());
    request.deadlineTimer.unref?.();
}

export function clearRequestDeadline(requestId, state = requestState) {
    const request = state[requestId];
    if (!request) return;
    clearTimeout(request.deadlineTimer);
    delete request.deadlineTimer;
}

// Node's request 'close' also fires after a complete body. Response 'close'
// before writableEnded is the disconnect that should stop synchronous work.
export function bindRequestCancellation({ req, res, requestId }) {
    const abort = () => cancelLocalRequest(requestId);
    const close = () => { if (!res.writableEnded) abort(); };
    req?.once?.('aborted', abort);
    res?.once?.('close', close);
    if (req?.aborted || (res?.destroyed && !res?.writableEnded)) abort();
    return () => {
        req?.removeListener?.('aborted', abort);
        res?.removeListener?.('close', close);
    };
}

// Streaming model calls can return while tool callbacks continue. Hold admission
// through the final progress event, including nested callbacks, or cancellation.
export function bindRequestAdmission(requestId, release, timeoutMs, state = requestState, options = {}) {
    const request = state[requestId] ||= {};
    request.admissionReleases ||= new Set();
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        const expiresAt = Date.now() + timeoutMs;
        request.admissionDeadline = request.admissionDeadline
            ? Math.min(request.admissionDeadline, expiresAt)
            : expiresAt;
    }
    let released = false;
    const finish = async () => {
        if (released) return;
        released = true;
        clearTimeout(timer);
        request.admissionReleases.delete(finish);
        try { await release(); } catch { /* shared crash-safe lease expires */ }
    };
    const timer = setTimeout(() => {
        if (released) return;
        const message = options?.timeoutMessage || 'Request timed out before completing.';
        const canceled = cancelLocalRequest(requestId, state, { reason: 'timeout', message });
        if (canceled) {
            try { options?.onTimeout?.(requestId, message); } catch { /* best-effort terminal notification */ }
        }
    }, timeoutMs);
    timer.unref?.();
    request.admissionReleases.add(finish);
    return finish;
}

export function completeRequestAdmissions(requestId, state = requestState) {
    for (const finish of state[requestId]?.admissionReleases || []) void finish();
}
