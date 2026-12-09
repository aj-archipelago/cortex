import { applyEndpointAuth } from '../../lib/azureAuthTokenHelper.js';
// OpenAIImagePlugin.js
import ModelPlugin from './modelPlugin.js';
import axios from 'axios';
import RequestMonitor from '../../lib/requestMonitor.js';
import { publishRequestProgress } from '../../lib/redisSubscription.js';
import logger from '../../lib/logger.js';

const requestDurationEstimator = new RequestMonitor(10);

class OpenAIImagePlugin extends ModelPlugin {
    constructor(pathway, model) {
        super(pathway, model);
    }

    // Implement the method to call the DALL-E API
    async execute(text, parameters, _, cortexRequest) {
        const { pathwayResolver } = cortexRequest;
        cortexRequest.data = JSON.stringify({ prompt: text });

        const { requestId } = pathwayResolver;
        const callid = requestDurationEstimator.startCall();
        const run = async () => {
            try {
                // Azure allocates an operation per successful submit. Only retry
                // an explicit rate-limit rejection, never race a second submit.
                cortexRequest.executionPolicy = { maxAttempts: 2, retryStatuses: [429], allowDuplicateRequests: false };
                const operation = await this.executeRequest(cortexRequest);
                if (!operation?.id) throw new Error('Azure returned no image operation ID');
                return await this.getStatus(cortexRequest, operation.id, requestId, callid);
            } catch (error) {
                const message = `Error generating image: ${error?.message || error}`;
                logger.error(message);
                if (parameters.async) await publishRequestProgress({ requestId, status: 'failed', progress: 1, data: JSON.stringify({ error: message }) });
                return message;
            } finally {
                requestDurationEstimator.endCall(callid);
            }
        };
        if (!parameters.async) return run();
        void run().catch(error => logger.error(error.message));
    }

    async getStatus({url, headers, selectedEndpoint}, operationId, requestId, callid) {
        const statusUrl = new URL(url);
        statusUrl.pathname = statusUrl.pathname.replace(/images\/generations:submit$/, `operations/images/${encodeURIComponent(operationId)}`);
        for (let attempt = 0; attempt < 31; attempt++) {
            const response = (await axios.get(statusUrl.href, {
                cache: false,
                headers: await applyEndpointAuth(selectedEndpoint, headers, { azureAuthTokenHelper: this.config.get('azureAuthTokenHelper') }),
            })).data;
            const { status } = response;
            if (['failed', 'canceled', 'cancelled'].includes(status)) throw new Error(response.error?.message || status);
            const complete = status === 'succeeded';
            const data = complete ? JSON.stringify(response) : null;
            await publishRequestProgress({ requestId, status, progress: complete ? 1 : requestDurationEstimator.calculatePercentComplete(callid), data });
            if (complete) return data;
            if (attempt < 30) await new Promise(resolve => setTimeout(resolve, 2000));
        }
        throw new Error('Image operation did not finish before the polling deadline');
    }
}

export default OpenAIImagePlugin;
