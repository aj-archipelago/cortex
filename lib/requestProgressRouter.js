// Request IDs retain the subscription API's existing authorization boundary.
// Terminal results stay in the owning process for a bounded reconnect window;
// Redis carries the same encrypted progress messages as live delivery.
export function createRequestProgressRouter({
    requestState, publishLocal, publishRemote, forwardSubscriptions,
    startRequest = (_id, state, remote) => { state.resolver?.(state.args, remote); },
    now = Date.now, retentionMs = 20 * 60 * 1000, maxResults = 1000,
    maxBytes = 16 * 1024 * 1024, maintenanceMs = 60_000, onStats,
}) {
    const completed = new Map();
    let replayBytes = 0;

    function remove(requestId) {
        const entry = completed.get(requestId);
        if (entry) replayBytes -= entry.bytes;
        completed.delete(requestId);
    }

    function sweep() {
        for (const [id, entry] of completed) if (entry.expiresAt <= now()) remove(id);
    }

    const getStats = () => ({ replayResults: completed.size, replayBytes });
    const maintenance = setInterval(() => { sweep(); onStats?.(getStats()); }, maintenanceMs);
    maintenance.unref?.();

    function terminal(requestId) {
        const entry = completed.get(requestId);
        if (entry && entry.expiresAt > now()) return JSON.parse(entry.serialized);
        remove(requestId);
        return null;
    }

    async function publishRequestProgress(data) {
        const state = Object.hasOwn(requestState, data?.requestId) ? requestState[data.requestId] : null;
        if (state && data.progress === 1) {
            sweep();
            remove(data.requestId);
            // Store a detached wire representation, never a resolver or payload
            // graph supplied by a caller. Oversize output is still delivered live.
            const serialized = JSON.stringify(data);
            const bytes = Buffer.byteLength(serialized, 'utf8');
            if (bytes <= maxBytes && maxResults > 0) {
                completed.set(data.requestId, { serialized, bytes, expiresAt: now() + retentionMs });
                replayBytes += bytes;
                while (completed.size > maxResults || replayBytes > maxBytes) remove(completed.keys().next().value);
            }
        }
        if (publishRemote && state?.useRedis) {
            await publishRemote(data);
        } else {
            publishLocal(data);
        }
    }

    async function subscribe(requestIds, remote) {
        const missing = [];
        for (const requestId of requestIds || []) {
            const state = Object.hasOwn(requestState, requestId) ? requestState[requestId] : null;
            // A reconnect can land on another instance after local execution
            // has started. Redis fanout also reaches the original subscriber.
            if (state && remote && publishRemote) state.useRedis = true;
            const result = terminal(requestId);
            if (result) {
                if (remote && publishRemote) await publishRemote(result);
                else publishLocal(result);
            } else if (!state) {
                missing.push(requestId);
            } else if (!state.started && !state.canceled) {
                state.started = true;
                state.useRedis = Boolean(remote && publishRemote);
                await startRequest(requestId, state, state.useRedis);
            }
        }
        if (!remote && missing.length && forwardSubscriptions) {
            await forwardSubscriptions(missing);
        }
    }

    return {
        getStats,
        sweep,
        dispose: () => { clearInterval(maintenance); completed.clear(); replayBytes = 0; },
        publishRequestProgress,
        publishRequestProgressSubscription: (ids) => subscribe(ids, false),
        handleSubscription: (ids) => subscribe(ids, true),
    };
}
