// Public, bounded probe summaries. Never include endpoints, traffic, or credentials.
export const PROBE_MAX_AGE_MS = 30 * 60 * 1000;

export function modelResponsiveness(model, now = Date.now()) {
    if (!model?.endpoints?.length) return { status: 'unknown' };
    const readings = [];
    let healthy = false;
    for (const endpoint of model.endpoints) {
        const monitor = endpoint.monitor;
        monitor?.maintain?.();
        if (!monitor?.healthy) continue;
        healthy = true;
        for (const sample of monitor.pingTtfbDurations?.toArray?.() || []) {
            const sampledAt = Number(new Date(sample.recordedAt));
            if (Number.isFinite(sample.ttfb) && sample.ttfb > 0 && sampledAt <= now && now - sampledAt <= PROBE_MAX_AGE_MS) {
                readings.push({ sampledAt, ms: sample.ttfb });
            }
        }
    }
    if (!healthy) return { status: 'unavailable' };
    if (!readings.length) return { status: 'unknown' };
    const timeToFirstByteMs = Math.round(readings.reduce((sum, r) => sum + r.ms, 0) / readings.length);
    return {
        status: timeToFirstByteMs <= 2000 ? 'quick' : timeToFirstByteMs <= 5000 ? 'moderate' : 'slow',
        timeToFirstByteMs,
        sampledAt: Math.max(...readings.map(r => r.sampledAt)),
        sampleCount: readings.length,
        expiresAt: Math.min(...readings.map(r => r.sampledAt)) + PROBE_MAX_AGE_MS,
    };
}

export function modelIsConfigured(model, getConfig = () => undefined) {
    if (!model?.endpoints?.length || model.metadata?.isAvailable === false) return false;
    const configKeys = { GCP_SERVICE_ACCOUNT_KEY: 'gcpServiceAccountKey', GEMINI_API_KEY: 'geminiApiKey' };
    return [model.metadata?.requiredEnv || []].flat().every(name =>
        Boolean(configKeys[name] ? getConfig(configKeys[name]) : process.env[name]));
}

export function fastestGroupMember(members, endpoints, getConfig, now = Date.now()) {
    const configured = members.filter(id => modelIsConfigured(endpoints[id], getConfig));
    const measured = configured.map(id => ({ id, reading: modelResponsiveness(endpoints[id], now) }))
        .filter(({ reading }) => reading.timeToFirstByteMs > 0);
    measured.sort((a, b) => a.reading.timeToFirstByteMs - b.reading.timeToFirstByteMs);
    // With no fresh comparable probes, retain the configured fallback order.
    // Never escape the curated group or interpret missing samples as zero latency.
    return measured[0]?.id || configured.find(id => modelResponsiveness(endpoints[id], now).status !== 'unavailable') || configured[0] || members[0] || null;
}
