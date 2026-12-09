// Vertex AI explicit context caching for Gemini generateContent requests.
//
// A caller opts in per request (`contextCache: true`). The stable prefix of the
// conversation (system instruction plus the leading turns up to the model turn
// that answers the first user turn carrying a file) is stored once as a Vertex
// `cachedContents` resource, and later requests send only the turns after it.
// No request waits for a cache: a miss starts the creation in the background
// and is sent uncached; requests after the creation resolves use the cache.
// A request that uses a cache with less than half its TTL left extends it by
// another TTL in the background, so a cache in use stays alive and expires one
// TTL after its last use.
// Every failure falls back to the normal uncached request: a cache problem must
// never fail the user's request.
//
// The cache index is kept in process. It holds only resource names and expiry
// times, never content.
import crypto from 'crypto';
import axios from 'axios';
import logger from './logger.js';

export const CONTEXT_CACHE_TTL_SECONDS = 900;
export const CONTEXT_CACHE_REUSE_MARGIN_MS = 60 * 1000;
export const CONTEXT_CACHE_UNCACHEABLE_MS = 15 * 60 * 1000;
export const CONTEXT_CACHE_CREATE_TIMEOUT_MS = 60 * 1000;
const CONTEXT_CACHE_MAX_ENTRIES = 500;

// Accepts true or "true" (REST callers send strings).
export const isContextCacheRequested = (value) => value === true || value === 'true';

// https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/google/models/m
// https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/m
export function parseVertexModelEndpoint(url) {
    if (typeof url !== 'string' || !url) return null;
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return null;
    }
    if (parsed.protocol !== 'https:' || !/(^|-)aiplatform\.googleapis\.com$/.test(parsed.hostname)) return null;
    const match = parsed.pathname.match(/^\/(v1|v1beta1)\/projects\/([^/]+)\/locations\/([^/]+)\/publishers\/([^/]+)\/models\/([^/:]+)/);
    if (!match) return null;
    const [, apiVersion, project, location, publisher, model] = match;
    const locationPath = `projects/${project}/locations/${location}`;
    return {
        host: parsed.host,
        apiVersion,
        project,
        location,
        model,
        modelPath: `${locationPath}/publishers/${publisher}/models/${model}`,
        cachedContentsUrl: `https://${parsed.host}/${apiVersion}/${locationPath}/cachedContents`,
    };
}

const hasMediaPart = (content) => Array.isArray(content?.parts)
    && content.parts.some(part => part && (part.fileData || part.inlineData));

// A signed http(s) link changes on every request, so a prefix that names one
// would create a new cache each time. Only gs:// files and inline data are stable.
const hasOnlyStableFileParts = (contents) => contents.every(content =>
    !Array.isArray(content?.parts) || content.parts.every(part =>
        !part?.fileData || (typeof part.fileData.fileUri === 'string' && part.fileData.fileUri.startsWith('gs://'))));

const isEmptyTools = (tools) => !tools || (Array.isArray(tools) && tools.length === 0);

// Prefix rule: the leading contents up to and including the first `model`
// content that follows a `user` content containing a fileData or inlineData
// part. Requests with tools or toolConfig are never cached (Vertex would need
// them inside the cache), there must be at least one turn after the prefix, and
// every fileData part in the prefix must be a gs:// URI.
export function splitCacheablePrefix(requestBody, { agent = false } = {}) {
    const contents = requestBody?.contents;
    if (agent) {
        // Cache system instructions and the complete tool contract together.
        // Keep all conversation turns in the suffix so growth does not create
        // a new resource each round. Vertex permits a system-only cache.
        if (!Array.isArray(contents) || !contents.length || !requestBody.systemInstruction) return null;
        return { prefix: [], rest: contents };
    }
    if (!Array.isArray(contents) || contents.length < 3) return null;
    if (!isEmptyTools(requestBody.tools) || requestBody.toolConfig) return null;

    const mediaIndex = contents.findIndex(content => content?.role === 'user' && hasMediaPart(content));
    if (mediaIndex < 0) return null;
    const modelOffset = contents.slice(mediaIndex + 1).findIndex(content => content?.role === 'model');
    if (modelOffset < 0) return null;
    const prefixEnd = mediaIndex + 1 + modelOffset;
    const prefix = contents.slice(0, prefixEnd + 1);
    const rest = contents.slice(prefixEnd + 1);
    if (rest.length === 0 || !hasOnlyStableFileParts(prefix)) return null;

    return { prefix, rest };
}

// `variant` separates caches whose request settings may change how the prefix
// is tokenized (generationConfig.mediaResolution). Empty keeps the plain key.
export function buildContextCacheKey(modelPath, systemInstruction, prefix, variant = '', tools, toolConfig) {
    const hash = crypto.createHash('sha256')
        .update(String(modelPath))
        .update('\n')
        .update(JSON.stringify(systemInstruction ?? null))
        .update('\n')
        .update(JSON.stringify(prefix));
    if (tools || toolConfig) hash.update('\n').update(JSON.stringify([tools ?? null, toolConfig ?? null]));
    if (variant) hash.update('\n').update(String(variant));
    return hash.digest('hex');
}

// Vertex refuses systemInstruction, tools and toolConfig alongside a cache.
export function buildCachedGenerateBody(uncachedBody, rest, cachedContentName) {
    const body = { ...uncachedBody, contents: rest, cachedContent: cachedContentName };
    delete body.systemInstruction;
    delete body.tools;
    delete body.toolConfig;
    return body;
}

const errorText = (error) => [
    error?.message,
    error?.data?.error?.message,
    error?.data?.error?.status,
    error?.response?.data?.error?.message,
    error?.response?.data?.error?.status,
].filter(Boolean).join(' ');

// requestExecutor reports a provider status only in its message ("HTTP error:
// 404 ..."), and modelPlugin.executeRequest re-wraps the error ("Execution
// failed for <pathway>: ...") without .status unless an executionPolicy is set.
const STATUS_IN_MESSAGE = /\b(?:HTTP error:|Request failed with status(?: code)?) (\d{3})\b/;

export function cachedRequestErrorStatus(error) {
    const direct = error?.status ?? error?.response?.status;
    if (Number.isInteger(direct)) return direct;
    const match = STATUS_IN_MESSAGE.exec(errorText(error));
    return match ? Number(match[1]) : undefined;
}

// The cache resource is gone: deleted, expired, or never visible to this caller.
export function isMissingCachedContentError(error) {
    return cachedRequestErrorStatus(error) === 404 || /NOT_FOUND|not found|expired/i.test(errorText(error));
}

// Vertex refused the cached request itself (any client error but a timeout or
// a rate limit); the uncached request may still work. 5xx, timeouts and 429s
// are not cache problems: requestExecutor has already retried them.
export function isRejectedCachedRequestError(error) {
    const status = cachedRequestErrorStatus(error);
    if (status === 408 || status === 429) return false;
    return (status >= 400 && status < 500)
        || /INVALID_ARGUMENT|FAILED_PRECONDITION|PERMISSION_DENIED|invalid argument|cached.?content/i.test(errorText(error));
}

const describeError = (error) => {
    const status = error?.response?.status ?? error?.status;
    const message = error?.response?.data?.error?.message ?? error?.message ?? String(error);
    return `${status ? `${status} ` : ''}${String(message).slice(0, 300)}`;
};

const defaultPost = (url, body, options) => axios.post(url, body, options);
const defaultPatch = (url, body, options) => axios.patch(url, body, options);

export class GeminiContextCache {
    constructor({
        post = defaultPost,
        patch = defaultPatch,
        now = Date.now,
        log = logger,
        ttlSeconds = CONTEXT_CACHE_TTL_SECONDS,
        reuseMarginMs = CONTEXT_CACHE_REUSE_MARGIN_MS,
        uncacheableMs = CONTEXT_CACHE_UNCACHEABLE_MS,
        createTimeoutMs = CONTEXT_CACHE_CREATE_TIMEOUT_MS,
        maxEntries = CONTEXT_CACHE_MAX_ENTRIES,
    } = {}) {
        this.post = post;
        this.patch = patch;
        this.now = now;
        this.log = log;
        this.ttlSeconds = ttlSeconds;
        this.reuseMarginMs = reuseMarginMs;
        this.uncacheableMs = uncacheableMs;
        this.createTimeoutMs = createTimeoutMs;
        this.maxEntries = maxEntries;
        this.entries = new Map();      // key -> { name, expiresAtMs }
        this.inflight = new Map();     // key -> Promise<entry|null>
        this.uncacheable = new Map();  // key -> untilMs
        this.unavailableTargets = new Map(); // location-level policy/access failures
        this.extensions = new Set();   // in-flight TTL extensions
    }

    // Returns { key, name } for a cache that exists now, or null to send the
    // request uncached. A miss starts the creation in the background and does
    // not wait for it. Never throws.
    acquire({ target, systemInstruction, prefix, authToken, variant = '', tools, toolConfig }) {
        const unavailableUntil = this.unavailableTargets.get(target.cachedContentsUrl);
        if (unavailableUntil > this.now()) return null;
        if (unavailableUntil) this.unavailableTargets.delete(target.cachedContentsUrl);
        const key = buildContextCacheKey(target.modelPath, systemInstruction, prefix, variant, tools, toolConfig);
        const now = this.now();

        const existing = this.entries.get(key);
        if (existing) {
            if (existing.expiresAtMs - this.reuseMarginMs > now) {
                this.extendIfHalfUsed(key, existing, target, authToken, now);
                return { key, name: existing.name };
            }
            this.entries.delete(key);
        }

        const blockedUntil = this.uncacheable.get(key);
        if (blockedUntil !== undefined) {
            if (blockedUntil > now) return null;
            this.uncacheable.delete(key);
        }

        // One creation per key at a time; this request does not wait for it.
        if (this.inflight.has(key) || this.inflight.size >= this.maxEntries) return null;

        this.log.info(`[gemini context cache] creating cache for key ${key.slice(0, 12)} in background; sending this request uncached`);
        const creation = Promise.resolve()
            .then(() => this.create({ key, target, systemInstruction, prefix, authToken, tools, toolConfig }))
            .catch(error => {
                this.safeMarkUncacheable(key, `creation failed: ${describeError(error)}`);
                return null;
            })
            .finally(() => this.inflight.delete(key))
            .catch(() => null);
        this.inflight.set(key, creation);
        return null;
    }

    // Resolves when every background creation and extension started so far has settled.
    waitForPendingCreations() {
        return Promise.all([...this.inflight.values(), ...this.extensions]);
    }

    // Pushes the expiry of a cache in use back by one TTL once less than half of
    // it is left, so a busy cache is extended at most once per half TTL. Never
    // waits and never throws. A failed extension leaves the cache to expire on
    // its own (a cache that is gone is dropped at once).
    extendIfHalfUsed(key, entry, target, authToken, now) {
        if (entry.extending || entry.extendFailed) return;
        if (entry.expiresAtMs - now > (this.ttlSeconds * 1000) / 2) return;
        entry.extending = true;
        const extension = Promise.resolve()
            .then(() => this.patch(`https://${target.host}/${target.apiVersion}/${entry.name}`, { ttl: `${this.ttlSeconds}s` }, {
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
                timeout: this.createTimeoutMs,
            }))
            .then(response => {
                const parsedExpiry = Date.parse(response?.data?.expireTime);
                entry.expiresAtMs = Number.isFinite(parsedExpiry) ? parsedExpiry : this.now() + this.ttlSeconds * 1000;
                this.log.info(`[gemini context cache] extended ${entry.name} by ${this.ttlSeconds}s`);
            })
            .catch(error => {
                entry.extendFailed = true;
                if (isMissingCachedContentError(error)) this.drop(key, entry.name);
                this.log.warn(`[gemini context cache] could not extend ${entry.name}; it expires on its own: ${describeError(error)}`);
            })
            .catch(() => {})
            .finally(() => {
                entry.extending = false;
                this.extensions.delete(extension);
            });
        this.extensions.add(extension);
    }

    async create({ key, target, systemInstruction, prefix, authToken, tools, toolConfig }) {
        const body = {
            model: target.modelPath,
            ...(systemInstruction ? { systemInstruction } : {}),
            ...(prefix.length ? { contents: prefix } : {}),
            ...(tools ? { tools } : {}),
            ...(toolConfig ? { toolConfig } : {}),
            ttl: `${this.ttlSeconds}s`,
        };
        try {
            const response = await this.post(target.cachedContentsUrl, body, {
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
                timeout: this.createTimeoutMs,
            });
            const name = response?.data?.name;
            if (typeof name !== 'string' || !name) {
                throw new Error('cachedContents response had no name');
            }
            const now = this.now();
            const parsedExpiry = Date.parse(response.data.expireTime);
            const entry = {
                name,
                expiresAtMs: Number.isFinite(parsedExpiry) ? parsedExpiry : now + this.ttlSeconds * 1000,
            };
            this.store(key, entry, now);
            this.log.info(`[gemini context cache] created ${name} for key ${key.slice(0, 12)}`);
            return entry;
        } catch (error) {
            // A location policy refusal applies to every prompt in this target.
            // Do not retry it for each user/prefix; ordinary inference continues.
            if (/gcp\.resourceLocations/.test(errorText(error))) {
                if (this.unavailableTargets.size >= this.maxEntries) this.unavailableTargets.delete(this.unavailableTargets.keys().next().value);
                this.unavailableTargets.set(target.cachedContentsUrl, this.now() + this.uncacheableMs);
            }
            this.safeMarkUncacheable(key, `creation failed: ${describeError(error)}`);
            return null;
        }
    }

    store(key, entry, now) {
        for (const [storedKey, stored] of this.entries) {
            if (stored.expiresAtMs <= now) this.entries.delete(storedKey);
        }
        while (this.entries.size >= this.maxEntries) {
            this.entries.delete(this.entries.keys().next().value);
        }
        this.entries.set(key, entry);
    }

    // Drop a stored entry, but only if it still names this resource.
    drop(key, name) {
        if (this.entries.get(key)?.name === name) this.entries.delete(key);
    }

    safeMarkUncacheable(key, reason) {
        try {
            this.markUncacheable(key, reason);
        } catch {
            this.uncacheable.set(key, this.now() + this.uncacheableMs);
        }
    }

    markUncacheable(key, reason) {
        this.entries.delete(key);
        const now = this.now();
        if (this.uncacheable.size >= this.maxEntries) {
            for (const [blockedKey, until] of this.uncacheable) {
                if (until <= now) this.uncacheable.delete(blockedKey);
            }
            while (this.uncacheable.size >= this.maxEntries) {
                this.uncacheable.delete(this.uncacheable.keys().next().value);
            }
        }
        this.uncacheable.set(key, now + this.uncacheableMs);
        this.log.warn(`[gemini context cache] not caching key ${key.slice(0, 12)} for ${Math.round(this.uncacheableMs / 60000)} min: ${reason}`);
    }
}

export const defaultGeminiContextCache = new GeminiContextCache();
