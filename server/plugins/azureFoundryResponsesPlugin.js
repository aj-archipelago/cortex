// azureFoundryResponsesPlugin.js
// Azure Foundry hosted-agent endpoint using the OpenAI Responses protocol.

import OpenAIResponsesPlugin from "./openAiResponsesPlugin.js";
import logger from "../../lib/logger.js";
import { executeRequest } from '../../lib/requestExecutor.js';
import { executeSearchRequest } from '../../lib/searchCacheRuntime.js';
import { admitSearch } from '../../lib/searchPolicyRuntime.js';
import { buildFoundrySearch, parseFoundrySearch, FOUNDRY_SEARCH_REVISION } from '../../lib/foundrySearch.js';

class AzureFoundryResponsesPlugin extends OpenAIResponsesPlugin {
  admitSearch(request) { return admitSearch(request); }
  sendSearchRequest(request) { return executeRequest(request); }
  removeAgentManagedBodyParams(cortexRequest) {
    if (!cortexRequest?.data || typeof cortexRequest.data !== "object") {
      return;
    }

    // Hosted-agent Responses endpoints own model/tool/reasoning configuration
    // server-side and reject these generic Responses fields when an agent is
    // embedded in the endpoint URL.
    delete cortexRequest.data.model;
    delete cortexRequest.data.reasoning;
    delete cortexRequest.data.tools;
    delete cortexRequest.data.tool_choice;
    delete cortexRequest.data.parallel_tool_calls;
  }

  async getRequestParameters(text, parameters, prompt) {
    const requestParameters = await super.getRequestParameters(
      text,
      parameters,
      prompt,
    );

    delete requestParameters.model;
    delete requestParameters.reasoning;
    delete requestParameters.tools;
    delete requestParameters.tool_choice;
    delete requestParameters.parallel_tool_calls;

    return requestParameters;
  }

  async executeRequest(cortexRequest) {
    this.removeAgentManagedBodyParams(cortexRequest);
    return super.executeRequest(cortexRequest);
  }

  removeEndpointQueryParamsFromBody(cortexRequest) {
    if (!cortexRequest?.data || typeof cortexRequest.data !== "object") {
      return;
    }

    for (const key of Object.keys(cortexRequest.selectedEndpoint?.params || {})) {
      delete cortexRequest.data[key];
    }
  }

  async addAzureAuthorization(cortexRequest) {
    const azureAuthTokenHelper = this.config.get("azureAuthTokenHelper");
    if (!azureAuthTokenHelper) {
      throw new Error("azureAuthTokenHelper is not configured");
    }

    try {
      const authToken = await azureAuthTokenHelper.getAccessToken();
      cortexRequest.addHeaders = {
        Authorization: `Bearer ${authToken}`,
      };
    } catch (error) {
      logger.warn(
        `[Azure Foundry Responses] Failed to get auth token: ${error.message}`,
      );
      throw error;
    }
  }

  async execute(text, parameters, prompt, cortexRequest) {
    if (['bing_afagent_search_results', 'bing_afagent'].includes(cortexRequest.pathway?.name)) {
      return this.executeSearch(text, parameters, cortexRequest);
    }
    await this.addAzureAuthorization(cortexRequest);
    this.removeEndpointQueryParamsFromBody(cortexRequest);
    return super.execute(text, parameters, prompt, cortexRequest);
  }

  async executeSearch(text, parameters, request) {
    if (!request.bypassLimiter) await this.admitSearch(request);
    const { data, keyParams, logicalParams } = buildFoundrySearch({ ...parameters, text: parameters.text || text }, 'gpt-6-luna');
    const url = new URL(request.url);
    if (!/\/api\/projects\/[^/]+\//.test(url.pathname)) throw new Error('Invalid Foundry project endpoint');
    const fresh = data.tools[0].search_context_size === 'medium';
    const agent = this.config.get(fresh ? 'foundrySearchFreshAgent' : 'foundrySearchAgent')
      || (fresh ? 'CortexSearchFreshLuna20261027' : 'CortexSearchLuna20261027');
    if (!/^[A-Za-z0-9-]{1,63}$/.test(agent)) throw new Error('Invalid Foundry search agent name');
    url.pathname = url.pathname.replace(/(\/api\/projects\/[^/]+)\/.*/, `$1/agents/${agent}/endpoint/protocols/openai/responses`);
    url.search = '?api-version=2025-11-15-preview';
    request.url = url.toString();
    request.urlSuffix = '';
    request.selectedEndpoint = { ...request.selectedEndpoint, params: {} };
    request.params = {};
    // Hosted definitions own model, tools, instructions and reasoning. These
    // endpoints use the app's existing Agent Consumer permission.
    request.data = Object.fromEntries(['input', 'include', 'max_output_tokens', 'max_tool_calls', 'store', 'stream']
      .map(key => [key, data[key]]));
    request.cache = false;
    request.stream = false;
    request.executionPolicy = { maxAttempts: 1, timeoutMs: 60_000, retryStatuses: [], allowDuplicateRequests: false };
    request.searchCache = { provider: 'foundry', keyParams: { revision: FOUNDRY_SEARCH_REVISION, agent, ...keyParams }, logicalParams,
      refresh: parameters.searchRefresh === true,
      maxAgeMs: Number.isFinite(parameters.searchMaxAgeSeconds) ? parameters.searchMaxAgeSeconds * 1000 : undefined };
    const response = await executeSearchRequest(request, async () => {
      await this.addAzureAuthorization(request);
      const raw = await this.sendSearchRequest(request);
      return { ...raw, data: { ...parseFoundrySearch(raw.data), model: raw.data.model } };
    });
    logger.info(JSON.stringify({ event: 'foundry_search', requestId: request.requestId,
      rootRequestId: request.pathwayResolver?.rootRequestId || request.requestId,
      model: response.data.model || 'unknown', agent, sourceCount: response.data.sources?.length || 0,
      cacheOutcome: response.searchCache?.outcome || 'disabled' }));
    return JSON.stringify({ ...response.data, ...(response.searchCache ? { searchCache: response.searchCache } : {}) });
  }

  parseResponse(data) {
    const parsed = super.parseResponse(data);
    const value =
      typeof parsed === "string"
        ? parsed
        : parsed?.output_text !== undefined
          ? parsed.output_text
          : parsed?.toString
            ? parsed.toString()
            : "";

    return JSON.stringify({ value, ...(parsed?.citations?.length ? { citations: parsed.citations } : {}) });
  }
}

export default AzureFoundryResponsesPlugin;
