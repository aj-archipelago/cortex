// Native screen enumeration and some OS dialogs cannot be cancelled. Discard
// late replies and let the caller recover immediately when a session ends.
export function untilStopped(promise, signal) {
    return new Promise((resolve, reject) => {
        const aborted = () => reject(signal.reason);
        if (signal.aborted) aborted();
        else signal.addEventListener('abort', aborted, { once: true });
        Promise.resolve(promise)
            .then(resolve, reject)
            .finally(() => signal.removeEventListener('abort', aborted));
    });
}
