import { Agent } from 'undici';
import dns from 'node:dns/promises';
import ipaddr from 'ipaddr.js';
import AzureAuthTokenHelper from './azureAuthTokenHelper.js';

const dispatcher = new Agent({ connect: { timeout: 2000 } });
const transportCodes = new Set(['UND_ERR_CONNECT_TIMEOUT', 'ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_SOCKET']);
export const browserErrorCode = error => error?.cause?.code || error?.code || error?.name || 'Error';
const unavailable = error => error?.name === 'TimeoutError' || transportCodes.has(browserErrorCode(error)) || error?.status >= 500;

export async function validatePublicWebUrl(value, resolve = dns.lookup) {
    const invalid = () => Object.assign(new Error('Only public HTTP/HTTPS destinations on ports 80 and 443 are supported'), { code: 'UNSAFE_DESTINATION' });
    if (typeof value !== 'string' || /[\x00-\x20\x7f\\]/.test(value)) throw invalid();
    let url;
    try { url = new URL(value); } catch { throw invalid(); }
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
        || (url.port && !['80', '443'].includes(url.port))
        || /(^localhost$|\.(localhost|local|internal)$)/i.test(host)) throw invalid();
    let timer;
    try {
        const addresses = await Promise.race([
            resolve(host, { all: true }),
            new Promise((_, reject) => { timer = setTimeout(() => reject(invalid()), 2000); timer.unref?.(); }),
        ]);
        if (!addresses.length || addresses.some(({ address }) => {
            const ip = ipaddr.parse(address);
            return ip.range() !== 'unicast' || address === '168.63.129.16';
        })) throw invalid();
    } catch { throw invalid(); } finally { clearTimeout(timer); }
    return url;
}

// Resolve only the operator-configured ACI resource, using the site's identity.
// Its Reader grant can be scoped to that one container group.
export async function resolveBrowserContainer(resourceId, signal) {
    if (!/^\/subscriptions\/[\w-]+\/resourceGroups\/[\w.-]+\/providers\/Microsoft\.ContainerInstance\/containerGroups\/[\w-]+$/i.test(resourceId)) {
        throw new Error('Invalid browser container resource ID');
    }
    const credential = new AzureAuthTokenHelper({ azureFoundryScope: 'https://management.azure.com/.default' }).getTokenCredential();
    const token = await credential.getToken('https://management.azure.com/.default', { abortSignal: signal });
    const response = await fetch(`https://management.azure.com${resourceId}?api-version=2023-05-01`, {
        headers: { Authorization: `Bearer ${token.token}` }, signal,
    });
    if (!response.ok) throw Object.assign(new Error('Browser address discovery failed'), { status: response.status });
    const group = await response.json();
    const ip = group.properties?.ipAddress?.ip;
    if (group.properties?.ipAddress?.type !== 'Private' || !ipaddr.isValid(ip)
        || ipaddr.parse(ip).kind() !== 'ipv4' || ipaddr.parse(ip).range() !== 'private') {
        throw new Error('Browser container has no private IPv4 address');
    }
    return ip;
}

export function createBrowserService({
    fetchPage = (...args) => fetch(...args),
    resolveContainer = resolveBrowserContainer,
    validateUrl = validatePublicWebUrl,
    now = Date.now,
    warn = () => {},
    info = () => {},
} = {}) {
    let state;
    function refresh(current, resourceId, baseUrl) {
        if (!resourceId) return Promise.resolve(current.url);
        if (current.pending) return current.pending;
        current.refreshedAt = now();
        current.pending = resolveContainer(resourceId, AbortSignal.timeout(3000)).then(ip => {
            const url = new URL(baseUrl); url.hostname = ip;
            if (current.url !== url.href) current.openUntil = 0;
            current.url = url.href;
            return current.url;
        }).catch(error => {
            warn({ event: 'browser_address_discovery_failed', code: browserErrorCode(error), status: error.status });
            return current.url;
        }).finally(() => { current.pending = null; });
        return current.pending;
    }
    async function scrape(current, args) {
        const url = new URL(`${current.url.replace(/\/$/, '')}/api/scrape`);
        url.searchParams.set('url', args.url);
        url.searchParams.set('take_screenshot', String(args.takeScreenshot === true));
        const response = await fetchPage(url.href, { dispatcher, signal: AbortSignal.timeout(30000) });
        if (!response.ok) {
            // Navigation/certificate failures are application results, even
            // when the helper reports an empty result as HTTP 502/504. Only
            // helper failures (with a BROWSER_* code) or transport failures
            // may use another provider.
            if (response.status >= 500) {
                let result;
                try { result = await response.json(); } catch { /* e.g. a gateway HTML error */ }
                if (['BROWSER_BUSY', 'BROWSER_TIMEOUT', 'BROWSER_PROCESS_FAILED', 'BROWSER_INVALID_RESPONSE'].includes(result?.code)) {
                    throw Object.assign(new Error(`Browser service returned error: ${response.status}`),
                        { code: result.code, status: response.status });
                }
                if (typeof result?.text === 'string' && typeof result?.error === 'string' && !result.code) return result;
            }
            if (!response.bodyUsed) await response.body?.cancel();
            throw Object.assign(new Error(`Browser service returned error: ${response.status}`), { status: response.status });
        }
        return response.json();
    }
    return async function fetchBrowserPage(args, { baseUrl, resourceId, jinaApiKey, requestId } = {}) {
        if (!baseUrl) throw new Error('Browser service is not configured');
        await validateUrl(args.url);
        const key = `${baseUrl}|${resourceId || ''}`;
        if (state?.key !== key) state = { key, url: new URL(baseUrl).href, openUntil: 0, lastCapacityError: -Infinity, refreshedAt: -Infinity };
        const current = state;
        // Refresh off the critical path; on a stale-address failure join this
        // single in-flight read and retry only if Azure reports a different IP.
        if (now() - current.refreshedAt > 60000) void refresh(current, resourceId, baseUrl);
        let error = Object.assign(new Error('Browser service temporarily unavailable'), { code: 'CIRCUIT_OPEN' });
        if (now() >= current.openUntil) {
            const attemptedUrl = current.url;
            try { const data = await scrape(current, args); current.openUntil = 0; current.lastCapacityError = -Infinity; return data; }
            catch (caught) {
                error = caught;
                if (!unavailable(error)) throw error;
                const isCapacityError = error.code === 'BROWSER_BUSY' || error.code === 'BROWSER_TIMEOUT';
                if (!isCapacityError) await refresh(current, resourceId, baseUrl);
                if (current.url !== attemptedUrl) {
                    try { return await scrape(current, args); }
                    catch (retryError) { error = retryError; if (!unavailable(error)) throw error; }
                }
                const at = now();
                if (error.code === 'BROWSER_BUSY' || error.code === 'BROWSER_TIMEOUT') {
                    // An isolated slow page or busy worker does not take the helper offline.
                    if (at - current.lastCapacityError <= 1000) current.openUntil = Math.max(current.openUntil, at + 1000);
                    current.lastCapacityError = at;
                } else current.openUntil = at + 30000;
                warn({ event: 'browser_service_unavailable', requestId, code: browserErrorCode(error), status: error.status });
            }
        }
        // Never fall back after a destination/policy/certificate rejection or
        // an application-level partial result. Only helper availability errors.
        if (!jinaApiKey) throw error;
        try {
            const response = await fetchPage(`https://r.jina.ai/${encodeURIComponent(args.url)}`, {
                headers: { Authorization: `Bearer ${jinaApiKey}` }, dispatcher, signal: AbortSignal.timeout(30000),
            });
            if (!response.ok) {
                await response.body?.cancel();
                throw new Error(`Web text fallback returned error: ${response.status}`);
            }
            const text = await response.text();
            if (!text.trim()) throw new Error('Web text fallback returned no content');
            info({ event: 'browser_fallback', requestId, reason: browserErrorCode(error), outcome: 'success' });
            return { url: args.url, text, source: 'jina',
                ...(args.takeScreenshot ? { error: 'Browser unavailable; text retrieved, but no screenshot was captured.' } : {}) };
        } catch (fallbackError) {
            warn({ event: 'browser_fallback', requestId, reason: browserErrorCode(error), outcome: 'failed' });
            throw fallbackError;
        }
    };
}

// Text extraction can succeed while an embedded scan viewer fails to load.
export function archiveViewerNotice(text) {
    if (typeof text !== 'string') return undefined;
    const viewerError = /(?:unable to open.{0,160}tilesource|HTTP [45]\d\d attempting to load TileSource|(?:iiif|tilesource).{0,65}(?:failed to load|HTTP [45]\d\d))/is;
    return viewerError.test(text)
        ? 'The page contains a scan viewer error. Catalogue text or OCR may still be available. The scan has not been verified.'
        : undefined;
}

export const archiveDocumentGuidance = 'For archives, distinguish catalogue or OCR text from the scanned document. Verify a requested scan or PDF by opening the actual asset before reporting it as accessible.';
