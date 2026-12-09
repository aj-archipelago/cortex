import { createHash } from 'node:crypto';
import { hasAssistantMemory } from './agentPromptCache.js';
import Bottleneck from 'bottleneck/es5.js';
import RequestMonitor from './requestMonitor.js';
import { config } from '../config.js';
import axios from 'axios';
import { setupCache } from 'axios-cache-interceptor';
import Redis from 'ioredis';
import logger from './logger.js';
import { v4 as uuidv4 } from 'uuid';
import { sanitizeBase64 } from './util.js';
import latencyTrace from './latencyTrace.js';
import { getModelGroupMembers, getModelGroupMemberReasoningEffort } from './modelGroups.js';
import { fastestGroupMember, modelIsConfigured } from './modelResponsiveness.js';
import { requestState, registerAbortRequest, retainRequest } from '../server/requestState.js';
import { finished } from 'node:stream';
import { googleQuotaReason } from './googleSearchQuota.js';
import { applyEndpointAuth } from './azureAuthTokenHelper.js';
import {
    buildModelRequestPayloadLog,
    buildModelRequestErrorSummary,
    buildModelRequestLogBase,
    logModelDebugEvent,
    logModelRequestEvent,
} from './modelRequestLog.js';

const connectionString = config.get('storageConnectionString');

if (!connectionString) {
    logger.info('No STORAGE_CONNECTION_STRING found in environment. Redis features (caching, pubsub, clustered limiters) disabled.')
} else {
    logger.info('Using Redis connection specified in STORAGE_CONNECTION_STRING.');
}

let client;

if (connectionString) {
    try {
        // Configure Redis with exponential backoff retry strategy
        const retryStrategy = (times) => {
            // Exponential backoff: 100ms, 200ms, 400ms, 800ms, 1600ms, 3200ms, 6400ms, 12800ms, 25600ms, 30000ms (max)
            const delay = Math.min(100 * Math.pow(2, times), 30000);
            // Stop retrying after 10 attempts (about 5 minutes total)
            if (times > 10) {
                logger.error(`Redis connection failed after ${times} attempts. Stopping retries.`);
                return null;
            }
            logger.warn(`Redis connection retry attempt ${times}, waiting ${delay}ms before next attempt`);
            return delay;
        };

        client = new Redis(connectionString, {
            retryStrategy,
            maxRetriesPerRequest: null, // Allow unlimited retries for connection issues
            enableReadyCheck: true,
            lazyConnect: false,
            connectTimeout: 10000, // 10 second connection timeout
        });

        // Handle Redis connection errors to prevent crashes
        client.on('error', (error) => {
            logger.error(`Redis client connection error: ${error}`);
        });

        client.on('connect', () => {
            logger.info('Redis client connected successfully');
        });

        client.on('ready', () => {
            logger.info('Redis client ready');
        });

        client.on('close', () => {
            logger.warn('Redis client connection closed');
        });

        client.on('reconnecting', (delay) => {
            logger.info(`Redis client reconnecting in ${delay}ms`);
        });
    } catch (error) {
        logger.error(`Redis connection error: ${error}`);
    }
}

const cortexId = config.get('cortexId');
const connection = client && new Bottleneck.IORedisConnection({ client: client });
const LIMITER_DATASTORE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LIMITER_JOB_EXPIRATION_MS = 11 * 60 * 1000;

let modelEndpoints = {};

const getLimiterErrorMessage = (err) => err?.message || String(err);

const buildLimiterScheduleOptions = (id, options = {}) => {
    const scheduleOptions = {
        ...options,
        expiration: options.expiration ?? DEFAULT_LIMITER_JOB_EXPIRATION_MS,
    };
    if (id) {
        scheduleOptions.id = id;
    }
    return scheduleOptions;
};

const createLimiter = (endpoint, name, index) => {
    const rps = endpoint.requestsPerSecond ?? 100;
    let limiterOptions = {
        minTime: 1000 / rps,
        maxConcurrent: rps,
        reservoir: rps,      // Number of tokens available initially
        reservoirRefreshAmount: rps,     // Number of tokens added per interval
        reservoirRefreshInterval: 1000, // Interval in milliseconds
    };

    // If Redis connection exists, add id and connection to enable clustering
    if (connection) {
        limiterOptions.id = `${cortexId}-${name}-${index}-limiter`; // Unique id for each limiter
        limiterOptions.connection = connection;  // Shared Redis connection
        // Bottleneck timeout is the Redis datastore TTL, not a request timeout.
        // Keep it comfortably above the longest limiter job expiration.
        limiterOptions.timeout = LIMITER_DATASTORE_TIMEOUT_MS;
    }

    endpoint.limiter = new Bottleneck(limiterOptions);

    endpoint.limiter.on('error', (err) => {
        const errorMessage = getLimiterErrorMessage(err);
        const limiterName = `${cortexId}-${name}-${index}`;
        if (errorMessage.includes('UNKNOWN_CLIENT')) {
            logger.warn(`Limiter client state expired for ${limiterName}; Bottleneck will re-register and retry: ${errorMessage}`);
        } else if (errorMessage.includes('too many results to unpack')) {
            logger.error(`Limiter Redis cleanup failed for ${limiterName}; refusing to recreate limiter to avoid client churn: ${errorMessage}`);
        } else {
            logger.error(`Limiter error for ${limiterName}: ${errorMessage}`);
        }
    });

    endpoint.limiter.on('failed', (error, info) => {
        if (error.name === 'CanceledError') {
            logger.debug(`Limiter request cancelled for ${cortexId}-${name}-${index}: Id: ${info.options.id || 'none'}`);
            endpoint.monitor.incrementErrorCount();
        } else {
            const errorMsg = error?.message || error;
            const status = error?.status || 'unknown';
            logger.error(`Limiter request failed for ${cortexId}-${name}-${index}: Id: ${info.options.id || 'none'}: [${status}] ${errorMsg}`);
            // Log response data if available (helpful for debugging 400 errors)
            if (error?.responseData) {
                const responseDataStr = typeof error.responseData === 'string'
                    ? error.responseData.substring(0, 1000)
                    : JSON.stringify(error.responseData, null, 2).substring(0, 1000);
                logger.error(`Response data: ${responseDataStr}`);
            }
        }
    });

    endpoint.limiter.on('debug', (message) => {
        if (!message.includes('heartbeat.lua')) {
            logger.debug(`Limiter ${cortexId}-${name}-${index}: ${message}`);
        }
    });
}

const buildModelEndpoints = (config) => {
    modelEndpoints = JSON.parse(JSON.stringify(config.get('models')));
    logger.info(`Building ${connection ? 'Redis clustered' : 'local'} model rate limiters for ${cortexId}...`);
    for (const [name, model] of Object.entries(modelEndpoints)) {
        model.endpoints.forEach((endpoint, index) => {
            createLimiter(endpoint, name, index)
            endpoint.monitor = new RequestMonitor();
        });
    }

    const modelRedirects = config.get('modelRedirects') || {};
    for (const [oldName, newName] of Object.entries(modelRedirects)) {
        const target = modelEndpoints[resolveModelName(newName, config)];
        if (target) {
            modelEndpoints[oldName] = target;
            logger.info(`Model redirect: ${oldName} -> ${newName}`);
        } else {
            logger.warn(`Model redirect target '${newName}' not found for '${oldName}'; skipping`);
        }
    }
}

// Tunables for modelGroups dynamic selection.
// MODEL_SAMPLE_STALENESS_MS is consumed by the OOB sampler to decide which
// members to re-ping; it does NOT gate the picker. The picker always uses
// the latest measurement available — a stale measurement is still our best
// estimate, and the sampler keeps things current in the background.
// 15 min: we care about long-term latency drift, not short-term variance.
const MODEL_SAMPLE_STALENESS_MS = 15 * 60 * 1000;
const MODEL_GROUP_SLOWNESS_TOLERANCE = 1.2;

const memberLatencyStats = (memberName) => {
    const m = modelEndpoints[memberName];
    if (!m?.endpoints?.length) return null;
    let bestTTFB = Infinity;
    let anyHealthy = false;
    for (const ep of m.endpoints) {
        if (!ep.monitor) continue;
        if (!ep.monitor.healthy) continue;
        anyHealthy = true;
        const ttfb = ep.monitor.getAverageTTFB('ping');
        if (ttfb > 0 && ttfb < bestTTFB) bestTTFB = ttfb;
    }
    return {
        anyHealthy,
        bestTTFB: bestTTFB === Infinity ? null : bestTTFB,
    };
};

// Pick a member from a modelGroup using sampler-owned latency only. Live user
// traffic has arbitrary payloads, so its TTFB/call duration is not comparable
// across different model choices. Priority order is the tiebreaker when
// members are within MODEL_GROUP_SLOWNESS_TOLERANCE of fastest. The picker
// compares ping TTFB only; a streaming ping that never emits a chunk is not
// usable latency data, even if the HTTP connection itself completed.
const pickGroupMember = (group) => {
    const members = getModelGroupMembers(group);
    if (members.length === 0) return null;
    if (group.selection === 'priority') {
        const configured = members.filter(id => modelIsConfigured(modelEndpoints[id], key => config.get(key)));
        const healthyConfigured = configured.find(id => memberLatencyStats(id)?.anyHealthy);
        if (healthyConfigured) return healthyConfigured;
        const healthyAny = members.find(id => memberLatencyStats(id)?.anyHealthy);
        if (healthyAny) return healthyAny;
        return configured[0] || members[0];
    }
    if (group.selection === 'fastest') {
        return fastestGroupMember(members, modelEndpoints, key => config.get(key));
    }
    const stats = members.map(name => ({ name, s: memberLatencyStats(name) }));
    const usable = stats.filter(({ s }) => s && s.anyHealthy && s.bestTTFB);
    if (usable.length === 0) return members[0];
    const fastest = Math.min(...usable.map(x => x.s.bestTTFB));
    const inBand = (entry) => entry.s.bestTTFB <= fastest * MODEL_GROUP_SLOWNESS_TOLERANCE;
    for (const entry of stats) {
        if (entry.s?.anyHealthy && entry.s.bestTTFB && inBand(entry)) return entry.name;
    }
    return members[0];
};

const resolveModelGroupSelection = (name, resolverConfig = config) => {
    const redirects = resolverConfig.get('modelRedirects') || {};
    const visited = new Set();
    let current = name;
    while (redirects[current] && !visited.has(current)) {
        visited.add(current);
        current = redirects[current];
    }
    const groups = resolverConfig.get('modelGroups') || {};
    const group = groups[current];
    const picked = pickGroupMember(group);
    if (picked) {
        return {
            modelName: picked,
            groupName: current,
            reasoningEffort: getModelGroupMemberReasoningEffort(group, picked),
        };
    }
    return {
        modelName: current,
        groupName: null,
        reasoningEffort: null,
    };
};

const resolveModelName = (name, resolverConfig = config) => resolveModelGroupSelection(name, resolverConfig).modelName;

let currentIndex = 0; // for round-robin selection

const selectEndpoint = (model, { affinityKey } = {}) => {
    if (!model || !Array.isArray(model.endpoints) || model.endpoints.length === 0) {
        return null;
    } else {
        logger.debug(`Selecting endpoint for model ${model.name}...`);
        if (model.endpoints.length === 1) {
            logger.debug(`Only one endpoint for model ${model.name}. No selection required.`);
            return model.endpoints[0];
        }

        let healthyEndpoints = model.endpoints.filter(endpoint => endpoint.monitor.healthy);
        if (healthyEndpoints.length === 0) {
            const selectedEndpoint = model.endpoints[currentIndex % model.endpoints.length];
            currentIndex++;
            logger.warn(`No healthy endpoints for model ${model.name}. Using round-robin selection. Selected: ${selectedEndpoint.name || 'default'}`);
            return selectedEndpoint;
        }

        // Deterministic chat affinity keeps provider caches in the same region
        // across workers and rounds. Retries omit the key and retain failover.
        if (affinityKey) {
            const score = endpoint => createHash('sha256').update(`${affinityKey}\n${endpoint.name || endpoint.url}`).digest('hex');
            return healthyEndpoints.reduce((best, endpoint) => !best || score(endpoint) > score(best) ? endpoint : best, null);
        }

        healthyEndpoints.forEach(endpoint =>{
            logger.debug(`Healthy endpoint: ${endpoint.name || 'default'}, duration: ${endpoint.monitor.getAverageCallDuration()}ms`);
        })

        let selectedEndpoint;
        const durations = healthyEndpoints.map(endpoint => endpoint.monitor.getAverageCallDuration());
        if (shouldUseRoundRobin(durations)) {
            selectedEndpoint = healthyEndpoints[currentIndex % healthyEndpoints.length];
            currentIndex++;
            logger.debug(`All endpoints are performing similarly. Using round-robin selection. Selected: ${selectedEndpoint.name || 'default'}`);
        } else {
            selectedEndpoint = fastestEndpoint(healthyEndpoints);
            logger.debug(`Selected fastest endpoint: ${selectedEndpoint.name || 'default'}`);
        }

        return selectedEndpoint;
    }
}

const calculateStandardDeviation = (durations) => {
    const mean = durations.reduce((total, value) => total + value, 0) / durations.length;
    const variance = durations.reduce((total, value) => total + Math.pow(value - mean, 2), 0) / durations.length;
    return Math.sqrt(variance);
}

const shouldUseRoundRobin = (durations) => {
    const standardDeviation = calculateStandardDeviation(durations);
    const threshold = 10;
    return standardDeviation <= threshold;
}

const fastestEndpoint = (endpoints) => {
    return endpoints.reduce((fastest, current) => {
        if (current.monitor.getAverageCallDuration() < fastest.monitor.getAverageCallDuration()) {
            return current;
        } else {
            return fastest;
        }
    });
}

let cortexAxios = axios;

if (config.get('enableCache')) {
    // Setup cache
    cortexAxios = setupCache(axios, {
        // enable cache for all requests by default
        methods: ['get', 'post', 'put', 'delete', 'patch'],
        interpretHeader: false,
        ttl: 1000 * 60 * 60 * 24 * 7, // 7 days
    });
}

//log statistics about active endpoints
setInterval(() => {
  // Iterate over each model
  for (const [name, model] of Object.entries(modelEndpoints)) {
    // Iterate over each endpoint in the current model
    let endpointIndex = 0;
    model.endpoints.forEach((endpoint) => {
        const monitor = endpoint.monitor;
        if (!monitor) {
            // Skip if monitor does not exist
            return;
        }

        const callRate = monitor.getPeakCallRate();
        const avgTTFB = monitor.getAverageTTFB();
        const avgCallDuration = monitor.getAverageCallDuration();

        // Log if there's recent traffic OR if we still hold latency samples
        // (latency samples now persist past the 5-min ageout, so the picker
        // can use them even when call rate is 0).
        if (callRate > 0 || avgTTFB > 0 || avgCallDuration > 0) {
            const error429Rate = monitor.getError429Rate();
            const errorRate = monitor.getErrorRate();
            const sampleAgeMs = monitor.getSampleAge();
            const sampleAge = Number.isFinite(sampleAgeMs) ? `${Math.round(sampleAgeMs / 1000)}s` : 'never';
            logger.debug('------------------------');
            logger.debug(`Monitor of ${name} endpoint ${endpoint.name || endpointIndex} Call rate: ${callRate} calls/sec, ttfb: ${avgTTFB}ms, duration: ${avgCallDuration}ms, sampleAge: ${sampleAge}, 429 errors: ${error429Rate * 100}%, errors: ${errorRate * 100}%`);
            logger.debug('------------------------');
        }
        endpointIndex++;
    });
  }
}, 30000); // Log rates every 30 seconds

const requestWithMonitor = async (endpoint, url, data, axiosConfigObj, traceFields = {}) => {
    //logger.warn(`Requesting ${url} with data: ${JSON.stringify(data)}`);
    const callId = endpoint?.monitor?.startCall();
    const ttfbStart = Date.now();
    const metricSource = traceFields.metricSource || 'live';
    const requestLogBase = buildModelRequestLogBase({
        url,
        data,
        traceFields: {
            ...traceFields,
            endpoint: endpoint?.name || traceFields.endpoint,
            metricSource,
        },
        axiosConfigObj,
    });
    const span = latencyTrace.start('provider.http', {
        ...traceFields,
        endpoint: endpoint?.name || traceFields.endpoint,
        method: axiosConfigObj?.method || 'POST',
        stream: axiosConfigObj?.responseType === 'stream',
    });
    let response;
    try {
        logModelRequestEvent('model_request_start', requestLogBase);
        if (!traceFields.privateMemory && logger.isDebugEnabled()) {
            logModelDebugEvent(buildModelRequestPayloadLog({
                method: axiosConfigObj?.method || 'POST',
                url,
                data: sanitizeBase64(data),
            }));
        }
        const resolvedHeaders = await applyEndpointAuth(endpoint, axiosConfigObj?.headers, {
            azureAuthTokenHelper: config.get('azureAuthTokenHelper'),
        });
        const requestAxiosConfig = resolvedHeaders === axiosConfigObj?.headers
            ? axiosConfigObj
            : { ...axiosConfigObj, headers: resolvedHeaders };
        response = requestAxiosConfig?.method === 'GET'
            ? await cortexAxios.get(url, requestAxiosConfig)
            : await cortexAxios.post(url, data, requestAxiosConfig);
        if (response?.data && typeof response.data.on === 'function' && endpoint?.monitor) {
            // Stream: handler will call recordTTFB on first chunk via these refs.
            response.data._cortexTtfbMonitor = endpoint.monitor;
            response.data._cortexTtfbStart = ttfbStart;
            response.data._cortexTtfbSource = metricSource;
        }
        latencyTrace.end(span, {
            status: response?.status,
            cached: Boolean(response?.cached),
            responseKind: response?.data && typeof response.data.on === 'function' ? 'stream' : typeof response?.data,
        });
    } catch (error) {
        // throw new error with duration as part of the error data
        const { code, name } = error;
        const finalStatus = error?.response?.status ?? error?.status;
        const statusText = error?.response?.statusText ?? error?.statusText;
        let responseData = error?.response?.data;
        if (traceFields.privateMemory) {
            // Providers may echo the offending message or tool arguments.
            responseData?.destroy?.();
            responseData = { error: { message: 'Private assistant provider request failed.' } };
        }

        // For streaming requests with errors, the response data is a stream that needs to be consumed
        if (responseData && typeof responseData.on === 'function') {
            try {
                const chunks = [];
                for await (const chunk of responseData) {
                    chunks.push(chunk);
                }
                const streamContent = Buffer.concat(chunks).toString('utf-8');
                try {
                    responseData = JSON.parse(streamContent);
                } catch {
                    responseData = { rawContent: streamContent.substring(0, 2000) };
                }
            } catch (streamError) {
                logger.debug(`Could not read error stream: ${streamError.message}`);
                responseData = null;
            }
        }

        // Extract error message from various possible locations in the response
        const errorMessage = responseData?.message
            ?? responseData?.error?.message
            ?? responseData?.error?.status
            ?? (typeof responseData?.detail === 'string' ? responseData.detail : undefined)
            ?? responseData?.rawContent?.substring(0, 500)
            ?? error?.message
            ?? String(error);

        // Log full response data for debugging 4xx errors (especially 400)
        if (finalStatus >= 400 && finalStatus < 500 && responseData) {
            const responseDataStr = typeof responseData === 'string'
                ? responseData.substring(0, 2000)
                : JSON.stringify(responseData, null, 2).substring(0, 2000);
            logger.error(`HTTP ${finalStatus} error response data: ${responseDataStr}`);
        }

        const duration = endpoint?.monitor?.incrementErrorCount(callId, finalStatus, metricSource);
        logModelRequestEvent('model_request_failed', {
            ...requestLogBase,
            ...buildModelRequestErrorSummary({ error, responseData, status: finalStatus }),
            duration,
        });
        latencyTrace.end(span, {
            status: finalStatus,
            error: errorMessage,
            duration,
        });
        throw { code, message: errorMessage, status: finalStatus, statusText, name, responseData, duration, headers: error?.response?.headers || error?.headers };
    }
    let duration;
    if (response.status >= 200 && response.status < 300) {
        duration = endpoint?.monitor?.endCall(callId, metricSource);
    } else {
        duration = endpoint?.monitor?.incrementErrorCount(callId, response.status, metricSource);
    }
    logModelRequestEvent('model_request_succeeded', {
        ...requestLogBase,
        status: response.status,
        duration,
        cached: Boolean(response.cached),
        responseKind: response?.data && typeof response.data.on === 'function' ? 'stream' : typeof response?.data,
    });

    return { response, duration };
}

const MAX_RETRY = 6; // retries for error handling

const runWithLimiter = (cortexRequest, endpoint, scheduleOptions, task) => {
    if (cortexRequest?.bypassLimiter) {
        return task();
    }
    const resolver = cortexRequest?.pathwayResolver;
    const span = latencyTrace.start('provider.limiterWait', {
        requestId: resolver?.rootRequestId || cortexRequest.requestId,
        round: resolver?.modelRound, model: cortexRequest.model?.name,
    });
    return endpoint.limiter.schedule(
        buildLimiterScheduleOptions(scheduleOptions?.id, scheduleOptions),
        () => { latencyTrace.end(span); return task(); },
    );
};

const applyBypassTimeout = (cortexRequest, axiosConfigObj) => {
    if (cortexRequest.quotaRecoveryProbe) axiosConfigObj.cache = false;
    const timeoutSeconds = cortexRequest?.pathway?.timeout;
    if (cortexRequest?.bypassLimiter && timeoutSeconds) {
        axiosConfigObj.timeout = timeoutSeconds * 1000;
    }
    if (cortexRequest?.executionPolicy?.timeoutMs) {
        axiosConfigObj.timeout = cortexRequest.executionPolicy.timeoutMs;
    }
    return axiosConfigObj;
};

const isCancellationError = (error) => (
    error?.name === 'AbortError' ||
    error?.name === 'CanceledError' ||
    error?.code === 'ERR_CANCELED'
);

const makeRequest = async (cortexRequest) => {
    // retry certain errors up to MAX_RETRY times
    const policy = cortexRequest.executionPolicy;
    const maxRetry = cortexRequest?.bypassLimiter ? 1 : (policy?.maxAttempts ?? MAX_RETRY);
    for (let i = 0; i < maxRetry; i++) {
        // A settled attempt must not win the next retry's race or retain its body.
        let promises = [];
        const rootId = cortexRequest?.pathwayResolver?.rootRequestId || cortexRequest.requestId;
        const canceled = () => requestState[rootId]?.canceled || requestState[cortexRequest.requestId]?.canceled;
        const cancellationError = () => Object.assign(new Error('Request cancelled'), { name: 'AbortError' });
        if (canceled()) throw cancellationError();
        const { url, data, params, headers, cache, selectedEndpoint, requestId, pathway, model, stream, method} = cortexRequest;
        const traceBase = {
            requestId,
            pathway: pathway?.name,
            model: model?.name,
            modelType: model?.type,
            metricSource: cortexRequest?.bypassLimiter ? 'ping' : 'live',
            rootRequestId: cortexRequest?.pathwayResolver?.rootRequestId || requestId,
            round: cortexRequest?.pathwayResolver?.modelRound,
            trafficClass: cortexRequest?.bypassLimiter ? 'sampler' : cortexRequest?.pathwayResolver?.trafficClass,
            privateMemory: hasAssistantMemory(cortexRequest.pathwayResolver),
        };
        latencyTrace.mark('provider.attempt', {
            ...traceBase,
            retry: i,
            streamRequested: Boolean(stream || params?.stream || data?.stream),
        });

        const axiosConfigObj = applyBypassTimeout(cortexRequest, { params, headers, cache, method });
        const streamRequested = (stream || params?.stream || data?.stream);
        let resultPromise;

        const providerAbortController = new AbortController();
        axiosConfigObj.signal = providerAbortController.signal;
        const abortProviderRequest = () => {
            if (!providerAbortController.signal.aborted) {
                providerAbortController.abort();
            }
        };
        const disposers = [...new Set([rootId, requestId])]
            .map(id => registerAbortRequest(id, abortProviderRequest));
        const dispose = () => disposers.forEach(finish => finish());
        let cleanupAttempt = () => dispose();
        const dispatch = (endpointName) => {
            if (canceled() || providerAbortController.signal.aborted) throw cancellationError();
            cortexRequest.beforeDispatch?.();
            return requestWithMonitor(selectedEndpoint, url, data, axiosConfigObj, {
                ...traceBase,
                endpoint: endpointName,
                duplicateIndex: 0,
                retry: i,
            });
        };

        if (streamRequested && model.supportsStreaming) {
            axiosConfigObj.responseType = 'stream';
            cleanupAttempt = () => {};
            resultPromise = Promise.resolve().then(() => runWithLimiter(
                cortexRequest,
                selectedEndpoint,
                { expiration: pathway.timeout * 1000 + 1000, id: `${requestId}_${uuidv4()}` },
                () => dispatch(selectedEndpoint?.name || 'default')
            )).then(result => {
                let handedToStream = false;
                try {
                    const responseStream = result.response?.data;
                    if (typeof responseStream?.on === 'function' && result.response.status >= 200 && result.response.status < 300) {
                        // Headers are not completion: cancellation must remain
                        // live throughout consumption of the response body.
                        const cleanup = finished(responseStream, { readable: true, writable: false }, () => {
                            cleanup();
                            dispose();
                        });
                        handedToStream = true;
                    } else {
                        responseStream?.destroy?.();
                    }
                    return result;
                } finally {
                    if (!handedToStream) dispose();
                }
            }, error => {
                dispose();
                throw error;
            });
        } else {
            if (streamRequested) {
                logger.info(`[${requestId}] ${model.name || 'This model'} does not support streaming; sending non-streaming request`);
                if (axiosConfigObj.params) {
                    axiosConfigObj.params.stream = false;
                }
                if (data) {
                    data.stream = false;
                }
            }

            const endpointName = selectedEndpoint.name || model?.name || model;
            if (!cortexRequest.bypassLimiter && !selectedEndpoint.limiter) {
                resultPromise = Promise.reject(new Error(`No limiter for endpoint ${endpointName}!`));
            } else {
                resultPromise = runWithLimiter(
                    cortexRequest,
                    selectedEndpoint,
                    { expiration: pathway.timeout * 1000 + 1000, id: `${requestId}_${uuidv4()}` },
                    () => dispatch(endpointName)
                );
            }
        }

        try {
            const { response, duration } = await resultPromise.finally(() => cleanupAttempt());

            // if response status is 2xx
            if (response?.status >= 200 && response?.status < 300) {
                return { response, duration };
            } else {
                const error = new Error(`Request failed with status ${response?.status}`);
                error.response = response;
                error.duration = duration;
                throw error;
            }
        } catch (error) {
            if (isCancellationError(error) || canceled()) {
                logger.info(`[${requestId}] request canceled; skipping provider retry`);
                throw error;
            }

            // Handle both cases: error with response object and direct error object
            const status = error?.response?.status || error?.status || 502; // default to 502 if no status
            const duration = error?.duration;
            const response = error?.response || {error: error};
            // Quota failures cannot improve through six immediate retries.
            // The Google adapter owns fallback and the timed recovery probe.
            if (cortexRequest.model?.type === 'GOOGLE-CSE' && googleQuotaReason(error)) throw error;
            // A caller with bounded remote work owns its retry policy. In
            // particular, a timeout is not evidence that the worker is idle.
            if (policy && (!policy.retryStatuses.includes(status) || i === maxRetry - 1)) {
                throw error;
            }

            // Calculate backoff time - use Retry-After for 429s if available
            let backoffTime = 1000 * Math.pow(2, i);
            if (status === 429 && (response?.headers?.['retry-after'] || error?.headers?.['retry-after'])) {
                backoffTime = parseInt(response?.headers?.['retry-after'] || error?.headers?.['retry-after']) * 1000;
                logger.warn(`[${requestId}] rate limited (429); Retry-After: ${response?.headers?.['retry-after'] || error?.headers?.['retry-after']}s`);
            }
            if (policy) {
                backoffTime = Math.max(0, Math.min(Number.isFinite(backoffTime) ? backoffTime : 1000, 10000));
            }
            const jitter = backoffTime * 0.2 * Math.random();

            // if there is only one endpoint, only retry select error codes
            if (cortexRequest.model.endpoints.length === 1) {
                if (status !== 429 &&
                    status !== 408 &&
                    status !== 500 &&
                    status !== 502 &&
                    status !== 503 &&
                    status !== 504) {
                    return { response, duration };
                }
                // set up for a retry by reinitializing the request
                cortexRequest.initRequest();
            } else {
                // if there are multiple endpoints, retry everything by default
                // as it could be a temporary issue with one endpoint
                // certain errors (e.g. 400) are problems with the request itself
                // and should not be retried
                if (status == 400 || status == 413) {
                    return { response, duration };
                }
                // set up for a retry by selecting a new endpoint, which will also reinitialize the request
                cortexRequest.selectNewEndpoint();
            }

            if (i < maxRetry - 1) {
                logger.info(`[${requestId}] retrying request due to ${status} response; retry count: ${i + 1}; retrying in ${backoffTime + jitter}ms`);
                await new Promise(r => setTimeout(r, backoffTime + jitter));
            } else {
                return { response, duration };
            }
        }
    }
};

const executeRequest = async (cortexRequest) => {
    const release = retainRequest(cortexRequest?.requestId, cortexRequest?.pathwayResolver?.rootRequestId);
    try {
        const result = await makeRequest(cortexRequest);

        // Validate that we have a result and it contains response
        if (!result || !result.response) {
            throw new Error('No response received from request');
        }

        const { response, duration } = result;
        const requestId = cortexRequest.requestId;

        // Validate response object
        if (!response || typeof response !== 'object') {
            throw new Error('Invalid response object received');
        }

        const { data, cached } = response;

        if (cached) {
            logger.info(`[${requestId}] served with cached response`);
        }

        // Check for error object in the response
        if (response.error) {
            throw new Error(response.error.message || JSON.stringify(response.error));
        }

        // Check for HTTP error status
        if (response.status >= 400) {
            const errorMessage = response.data?.error?.message || response.statusText;
            const errorDetails = response.data ? `\nResponse data: ${JSON.stringify(response.data)}` : '';
            throw new Error(`HTTP error: ${response.status} ${errorMessage}${errorDetails}`);
        }

        return { data, duration, ...(cortexRequest.searchCache ? { status: response.status, headers: response.headers } : {}) };
    } catch (error) {
        // Add context to the error
        const requestId = cortexRequest?.requestId || 'unknown';
        const model = cortexRequest?.model?.name || 'unknown';
        const errorMessage = error.message || 'Unknown error occurred';

        const log = cortexRequest?.pathway?.suppressErrorLogging ? logger.debug.bind(logger) : logger.error.bind(logger);
        log(`Error in executeRequest for ${model} (requestId: ${requestId}): ${errorMessage}`);
        throw cortexRequest?.executionPolicy && !(error instanceof Error)
            ? Object.assign(new Error(errorMessage), error)
            : error;
    } finally {
        release();
    }
}

export {
    axios, executeRequest, buildModelEndpoints, selectEndpoint, modelEndpoints, createLimiter, resolveModelName, resolveModelGroupSelection,
    client as modelProbeRedis, pickGroupMember, MODEL_SAMPLE_STALENESS_MS, runWithLimiter, buildLimiterScheduleOptions
};
