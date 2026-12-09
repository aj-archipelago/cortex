// rest.js
// Thin orchestrator that registers all REST route handlers
// and re-exports the public API

import { normalizeResponseOutputText, isLikelyRequestId, extractPathwayErrorMessage } from './rest/restUtils.js';
import { createWeeklyCostMiddleware } from './rest/weeklyCostMiddleware.js';
import { registerGeminiRoute } from './rest/geminiRoute.js';
import { registerModelsRoute } from './rest/modelsRoute.js';
import { registerGenericPathwayRoutes } from './rest/genericPathwayRoute.js';
import { registerOpenAICompletionsRoute } from './rest/openaiCompletionsRoute.js';
import { registerAnthropicMessagesRoute } from './rest/anthropicMessagesRoute.js';
import { registerOpenAIResponsesRoute } from './rest/openaiResponsesRoute.js';

export function buildRestChatRoutes(openAIChatModels, models) {
    // Keep retired public IDs routable without listing them as current models.
    const chatRoutes = { ...openAIChatModels };
    for (const model of Object.values(models || {})) {
        const pathwayName = openAIChatModels[model.emulateOpenAIChatModel];
        if (pathwayName) {
            for (const alias of model.restChatAliases || []) chatRoutes[alias] ??= pathwayName;
        }
    }
    return chatRoutes;
}

function buildRestEndpoints(pathways, app, server, config) {
    if (config.get('enableRestEndpoints')) {
        const openAIChatModels = {};
        const openAICompletionModels = {};

        // Build model maps from pathway configuration
        for (const [name, pathway] of Object.entries(pathways)) {
            if (pathway.disabled) continue;

            if (pathway.emulateOpenAIChatModel) {
                openAIChatModels[pathway.emulateOpenAIChatModel] = name;
            }
            if (pathway.emulateOpenAICompletionModel) {
                openAICompletionModels[pathway.emulateOpenAICompletionModel] = name;
            }
        }

        const chatRoutes = buildRestChatRoutes(openAIChatModels, config.get('models'));

        // Applies to every public metered generation route, before streaming starts.
        app.post(['/v1/chat/completions', '/v1/completions', '/v1/messages', '/v1/responses'], createWeeklyCostMiddleware());

        // Register all route groups
        registerGenericPathwayRoutes(app, pathways, server);
        registerOpenAICompletionsRoute(app, pathways, chatRoutes, openAICompletionModels, server);
        registerAnthropicMessagesRoute(app, pathways, chatRoutes, openAICompletionModels, server);
        registerOpenAIResponsesRoute(app, pathways, chatRoutes, openAICompletionModels, server);
        registerGeminiRoute(app, pathways, chatRoutes, openAICompletionModels, server);
        registerModelsRoute(app, openAIChatModels, openAICompletionModels, config);
    }
}

export { buildRestEndpoints, normalizeResponseOutputText, isLikelyRequestId, extractPathwayErrorMessage };
