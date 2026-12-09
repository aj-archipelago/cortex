import { getEntityStore } from '../../../lib/MongoEntityStore.js';
import { manageColleagues } from '../../../lib/colleagues.js';
import { resolvePersonalEntityConfig } from './tools/shared/sys_entity_tools.js';
import { isCatalogReasoningEffort } from '../../../lib/reasoningEffort.js';
import { config } from '../../../config.js';
import { resolveModelName } from '../../../lib/requestExecutor.js';
export default {
    prompt: [],
    model: 'oai-gpt41-mini',
    json: true,
    manageTokenLength: false,
    inputParameters: {
        userId: '',
        action: 'list',
        entityId: '',
        settings: '{}',
    },
    executePathway: async ({ args }) => {
        try {
            return JSON.stringify(
                await manageColleagues(
                    getEntityStore(),
                    args,
                    resolvePersonalEntityConfig,
                    model => Boolean(config.get('models')?.[resolveModelName(model)]?.metadata?.isAgentic || config.get('modelGroups')?.[model]?.metadata?.isAgentic),
                    effort => isCatalogReasoningEffort(effort, config.get('models'), config.get('modelGroups') || {}),
                ),
            );
        } catch (error) {
            return JSON.stringify({ error: error.message });
        }
    },
};
