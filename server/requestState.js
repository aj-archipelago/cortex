// Execution state only. Terminal replay belongs to requestProgressRouter.
export const requestState = Object.create(null);
const lifetimes = new WeakMap();
const REGISTRATION_RETENTION_MS = 20 * 60 * 1000;

function lifetime(state) {
    if (!lifetimes.has(state)) lifetimes.set(state, { owners: 0, pending: null });
    return lifetimes.get(state);
}

function retire(requestId, state) {
    const life = lifetime(state);
    if (life.owners || life.pending || requestState[requestId] !== state) return;
    // Release admission even when a pathway returns no terminal progress event.
    for (const finish of state.admissionReleases || []) void finish();
    clearTimeout(state.deadlineTimer);
    delete state.deadlineTimer;
    delete requestState[requestId];
}

// A child also owns its root's cancellation flag and resolver until it settles.
// Disposers are idempotent; a deadline must not retire still-running execution.
export function retainRequest(requestId, rootRequestId) {
    let entries = [...new Set([requestId, rootRequestId].filter(Boolean))].map(id => {
        const state = requestState[id] ||= {};
        lifetime(state).owners++;
        return [id, state];
    });
    return () => {
        const owned = entries;
        entries = [];
        for (const [id, state] of owned) {
            lifetime(state).owners--;
            retire(id, state);
        }
    };
}

export function deferRequest(requestId, rootRequestId, retentionMs = REGISTRATION_RETENTION_MS) {
    const release = retainRequest(requestId, rootRequestId);
    const life = lifetime(requestState[requestId]);
    life.pending?.release();
    life.pending = { expiresAt: Date.now() + retentionMs, rootRequestId, release };
}

export function startRequest(requestId) {
    const state = requestState[requestId];
    if (!state) return;
    state.started = true;
    const life = lifetime(state);
    const pending = life.pending;
    life.pending = null;
    pending?.release();
}

export function discardPendingRequest(requestId) {
    const state = requestState[requestId];
    if (!state) return;
    const life = lifetimes.get(state);
    if (!life?.pending) return;
    delete state.args;
    delete state.resolver;
    delete state.pathwayResolver;
    const pending = life.pending;
    life.pending = null;
    pending.release();
}

export function prunePendingRequests(now = Date.now()) {
    for (const [id, state] of Object.entries(requestState)) {
        if (lifetimes.get(state)?.pending?.expiresAt <= now) discardPendingRequest(id);
    }
}

export function discardPendingChildren(rootRequestId) {
    for (const [id, state] of Object.entries(requestState)) {
        if (id !== rootRequestId && lifetimes.get(state)?.pending?.rootRequestId === rootRequestId) {
            discardPendingRequest(id);
        }
    }
}

// A set releases completed provider calls independently of active siblings.
export function registerAbortRequest(requestId, abort) {
    if (!requestId || typeof abort !== 'function') return () => {};
    const release = retainRequest(requestId);
    const state = requestState[requestId];
    if (!state.abortCallbacks) {
        state.abortCallbacks = new Set();
        if (state.abortRequest) state.abortCallbacks.add(state.abortRequest);
        state.abortRequest = () => {
            for (const callback of [...state.abortCallbacks]) {
                try { callback(); } catch { /* still cancel sibling operations */ }
            }
        };
    }
    // Even repeated registrations of the same callback have distinct ownership.
    let callback = () => abort();
    state.abortCallbacks.add(callback);
    if (state.canceled) {
        try { callback(); } catch { /* registration still has a disposer */ }
    }
    return () => {
        if (!callback) return;
        state.abortCallbacks.delete(callback);
        callback = null;
        if (!state.abortCallbacks.size) {
            delete state.abortCallbacks;
            delete state.abortRequest;
        }
        release();
    };
}

export function getRequestStateStats() {
    const states = Object.values(requestState);
    return {
        requestEntries: states.length,
        requestOwners: states.reduce((n, state) => n + (lifetimes.get(state)?.owners || 0), 0),
        pendingRequests: states.filter(state => lifetimes.get(state)?.pending).length,
        abortHooks: states.reduce((n, state) => n + (state.abortCallbacks?.size || 0), 0),
    };
}

const maintenance = setInterval(prunePendingRequests, 60_000);
maintenance.unref?.();
