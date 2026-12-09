import { publisherClient } from '../lib/redisSubscription.js';
import { readPrediction } from '../lib/replicatePredictionRecovery.js';

export default {
    prompt: [],
    inputParameters: { originalRequestId: '' },
    enableGraphqlCache: false,
    executePathway: async ({ args, resolver }) => {
        const state = await readPrediction(publisherClient, resolver.storageGrant?.claims?.sub,
            args.originalRequestId, resolver.config.get('replicateApiKey'));
        return JSON.stringify(state);
    },
};
