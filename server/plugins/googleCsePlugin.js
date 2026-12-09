import ModelPlugin from './modelPlugin.js';
import logger from '../../lib/logger.js';
import { config } from '../../config.js';
import { getGoogleQuotaCircuit } from '../../lib/googleSearchFailoverRuntime.js';
import { searchWithQuotaFailover } from '../../lib/googleSearchQuota.js';
import { requestState } from '../requestState.js';
import { admitSearch, withSearchAdmission } from '../../lib/searchPolicyRuntime.js';

class GoogleCsePlugin extends ModelPlugin {
    constructor(pathway, model) {
        super(pathway, model);
    }

    getQuotaCircuit() { return getGoogleQuotaCircuit(); }
    admitSearch(request) { return admitSearch(request); }

    async callFoundry(args, resolver) {
        const { callPathway } = await import('../../lib/pathwayTools.js');
        return callPathway('bing_afagent_search_results', args, resolver);
    }

    getRequestParameters(text, parameters = {}, prompt) {
        const env = config.getEnv();
        const apiKey = env["GOOGLE_CSE_KEY"];
        const cxEnv = env["GOOGLE_CSE_CX"];

        if (!apiKey) {
            throw new Error("GOOGLE_CSE_KEY is not set in the environment variables!");
        }
        const cxParam = parameters.cx || cxEnv;
        if (!cxParam) {
            throw new Error("GOOGLE_CSE_CX is not set in the environment variables!");
        }

        const {
            q,                // query string
            num,              // number of results (1..10)
            start,            // start index for paging
            safe,             // 'off' or 'active'
            dateRestrict,     // e.g., 'd1', 'w1', 'm1', 'y1'
            siteSearch,       // restrict to site/domain
            siteSearchFilter, // 'e' to exclude or 'i' to include
            searchType,       // 'image' for image results
            gl,               // country code
            hl,               // interface language
            lr,               // language restrict, e.g., 'lang_en'
            sort,             // sorting expression
            exactTerms,       // required terms
            excludeTerms,     // terms to exclude
            orTerms,          // alternative terms
            fileType,         // restrict by filetype
        } = parameters;

        const query = q || text || '';
        if (!query || query.trim() === '') {
            throw new Error("Google Custom Search requires a non-empty query parameter (q or text)");
        }

        const params = {
            key: apiKey,
            cx: cxParam,
            q: query,
        };

        // Add optional parameters if present
        if (num !== undefined) params.num = num;
        if (start !== undefined) params.start = start;
        if (safe) params.safe = safe; // 'off' | 'active'
        if (dateRestrict) params.dateRestrict = dateRestrict;
        if (siteSearch) params.siteSearch = siteSearch;
        if (siteSearchFilter) params.siteSearchFilter = siteSearchFilter; // 'e' | 'i'
        if (searchType) params.searchType = searchType; // 'image'
        if (gl) params.gl = gl;
        if (hl) params.hl = hl;
        if (lr) params.lr = lr;
        if (sort) params.sort = sort;
        if (exactTerms) params.exactTerms = exactTerms;
        if (excludeTerms) params.excludeTerms = excludeTerms;
        if (orTerms) params.orTerms = orTerms;
        if (fileType) params.fileType = fileType;

        return {
            data: [],
            params
        };
    }

    async execute(text, parameters, prompt, cortexRequest) {
        const env = config.getEnv();
        if (!cortexRequest.bypassLimiter && (!env.GOOGLE_CSE_KEY || !(parameters.cx || env.GOOGLE_CSE_CX))) {
            const admission = await this.admitSearch(cortexRequest);
            return withSearchAdmission(admission, () => this.executeFoundryFallback(text, parameters, cortexRequest,
                { reason: 'cse_unconfigured', retryAt: admission.retryAt }));
        }
        const requestParameters = this.getRequestParameters(text, parameters, prompt);

        cortexRequest.data = requestParameters.data;
        cortexRequest.params = requestParameters.params;
        cortexRequest.method = 'GET';
        cortexRequest.searchCache = { provider: 'google_cse', refresh: parameters?.searchRefresh === true,
            maxAgeMs: parameters?.searchMaxAgeSeconds === undefined ? undefined : Number(parameters.searchMaxAgeSeconds) * 1000 };
        // URL already points to https://www.googleapis.com/customsearch/v1

        // Provider health checks must report Google's own state.
        if (cortexRequest.bypassLimiter) return this.executeRequest(cortexRequest);

        const admission = await this.admitSearch(cortexRequest);
        if (admission.provider === 'foundry') {
            return withSearchAdmission(admission, () => this.executeFoundryFallback(text, parameters, cortexRequest,
                { reason: 'user_allowance', retryAt: admission.retryAt }));
        }
        cortexRequest.searchCache = { provider: 'google_cse', refresh: parameters?.searchRefresh === true,
            maxAgeMs: Number.isFinite(parameters?.searchMaxAgeSeconds) ? parameters.searchMaxAgeSeconds * 1000 : undefined };
        const rootRequestId = cortexRequest.pathwayResolver?.rootRequestId || cortexRequest.requestId;
        return searchWithQuotaFailover({
            circuit: this.getQuotaCircuit(),
            checkCancelled: () => {
                if (requestState[rootRequestId]?.canceled || requestState[cortexRequest.requestId]?.canceled) {
                    throw Object.assign(new Error('Request cancelled'), { name: 'AbortError' });
                }
            },
            google: permit => {
                cortexRequest.quotaRecoveryProbe = permit.probe;
                // Recovery must be demonstrated by Google, not a cached result.
                if (permit.probe) cortexRequest.searchCache = undefined;
                cortexRequest.executionPolicy = { maxAttempts: permit.probe ? 1 : 2, timeoutMs: 15_000,
                    retryStatuses: [408, 500, 502, 503, 504], allowDuplicateRequests: false };
                return this.executeRequest(cortexRequest);
            },
            foundry: state => withSearchAdmission(admission,
                () => this.executeFoundryFallback(text, parameters, cortexRequest, state)),
            onRoute: route => logger.info(JSON.stringify({ event: 'search_provider_route',
                requestId: cortexRequest.requestId, rootRequestId, ...route })),
        });
    }

    async executeFoundryFallback(text, parameters, cortexRequest, state) {
        const { normalizeBingAgentResults } = await import('../../pathways/system/entity/tools/sys_tool_bing_search.js');
        if (parameters.searchType || Number(parameters.start || 1) !== 1 || parameters.cx) {
            throw new Error('CSE is unavailable for this request. Foundry fallback supports first-page web search; image search, pagination and custom search engines must wait for CSE recovery.');
        }
        const count = Number(parameters.num ?? 10);
        if (!Number.isInteger(count) || count < 1 || count > 10) throw new Error('Search result count must be an integer between 1 and 10.');
        const query = parameters.q || text;
        const language = parameters.lr?.replace(/^lang_/, '') || parameters.hl || (/[\u0600-\u06ff]/.test(query) ? 'ar' : 'en');
        const constraints = Object.fromEntries(['safe', 'dateRestrict', 'siteSearch', 'siteSearchFilter',
            'gl', 'hl', 'lr', 'sort', 'exactTerms', 'excludeTerms', 'orTerms', 'fileType']
            .filter(key => parameters[key]).map(key => [key, parameters[key]]));
        const response = await this.callFoundry({
            text: query, count, set_lang: language,
            market: parameters.gl ? `${language}-${parameters.gl}` : '',
            freshness: parameters.dateRestrict || '', searchConstraints: JSON.stringify(constraints),
            searchRefresh: parameters.searchRefresh === true, searchMaxAgeSeconds: parameters.searchMaxAgeSeconds,
            stream: false, async: false, useMemory: false,
        }, cortexRequest.pathwayResolver);
        if (response == null || response === '') {
            const rootRequestId = cortexRequest.pathwayResolver?.rootRequestId || cortexRequest.requestId;
            if (requestState[rootRequestId]?.canceled || requestState[cortexRequest.requestId]?.canceled) {
                throw Object.assign(new Error('Request cancelled'), { name: 'AbortError' });
            }
            throw new Error('Foundry search did not return results');
        }
        let envelope;
        try { envelope = JSON.parse(response); } catch { throw new Error('Foundry search returned an invalid response'); }
        if (!envelope || typeof envelope !== 'object' || envelope.error || !envelope.value) throw new Error('Foundry search did not return results');
        let results = normalizeBingAgentResults(envelope.value, query).filter(result => {
            try { return ['http:', 'https:'].includes(new URL(result.url).protocol); } catch { return false; }
        });
        if (parameters.siteSearch) {
            const site = parameters.siteSearch.replace(/^https?:\/\//, '').replace(/\/$/, '').toLowerCase();
            results = results.filter(result => {
                const url = new URL(result.url);
                const matches = site.includes('/') ? `${url.hostname}${url.pathname}`.toLowerCase().startsWith(site)
                    : url.hostname.toLowerCase() === site || url.hostname.toLowerCase().endsWith(`.${site}`);
                return parameters.siteSearchFilter === 'e' ? !matches : matches;
            });
        }
        if (!results.length) {
            let emptyResults = false;
            try { emptyResults = JSON.parse(envelope.value)?.results?.length === 0; } catch { /* malformed response */ }
            if (!emptyResults && !parameters.siteSearch) throw new Error('Foundry search returned no usable source URLs; please try again later.');
        }
        const items = results.slice(0, count).map(result => ({
            title: result.title, link: result.url, snippet: result.content,
        }));
        return JSON.stringify({ items, _searchProvider: 'foundry',
            _searchFallback: { reason: state.reason, retryAt: new Date(state.retryAt).toISOString(),
                ...(state.reason !== 'user_allowance' ? { googleRetryAt: new Date(state.retryAt).toISOString() } : {}),
                constraintsMode: 'best_effort' }, citations: envelope.citations || [],
            ...(envelope.searchCache ? { _searchCache: envelope.searchCache } : {}) });
    }

    parseResponse(data) {
        // Return raw JSON string for the pathway/tool to parse
        return JSON.stringify(data);
    }

    logRequestData(data, responseData, prompt) {
        const responseText = this.parseResponse(responseData);
        const { length, units } = this.getLength(responseText || '');
        logger.info(`[Google CSE response received containing ${length} ${units}]`);
        prompt && prompt.debugInfo && (prompt.debugInfo += `\n${JSON.stringify(data)}`);
    }
}

export default GoogleCsePlugin;
