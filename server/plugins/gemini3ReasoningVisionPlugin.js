import { resolveReasoningEffort } from '../../lib/reasoningEffort.js';
import Gemini3ImagePlugin from './gemini3ImagePlugin.js';
import CortexResponse from '../../lib/cortexResponse.js';
import logger from '../../lib/logger.js';

class Gemini3ReasoningVisionPlugin extends Gemini3ImagePlugin {

    constructor(pathway, model) {
        super(pathway, model);
    }

    // Gemini 3 chat models support Vertex explicit context caching (including
    // on the global endpoint). Gemini25ImagePlugin opts its image subclasses
    // out; this plugin opts back in. The cached request is built in
    // Gemini15ChatPlugin.execute after getRequestParameters, so the
    // thinkingConfig set below is kept and nothing here re-adds
    // systemInstruction or tools.
    supportsExplicitContextCache() {
        return this.model.disableExplicitContextCache !== true;
    }

    // Override to include thoughtSignature - required by Gemini 3 for function call history
    buildFunctionCallPart(toolCall, args) {
        const part = {
            functionCall: {
                name: toolCall.function.name,
                args: args
            }
        };
        // Include thoughtSignature if present - required by Gemini 3+ models
        // If thoughtSignature was lost (e.g., during history persistence), use the documented
        // dummy value to skip validation - see https://ai.google.dev/gemini-api/docs/thought-signatures
        if (toolCall.thoughtSignature) {
            part.thoughtSignature = toolCall.thoughtSignature;
        } else {
            // Fallback: use documented dummy signature to prevent 400 errors
            // This allows the request to proceed but may affect reasoning quality
            part.thoughtSignature = "skip_thought_signature_validator";
        }
        return part;
    }

    // Override to capture thoughtSignature from Gemini 3 functionCall responses
    buildToolCallFromFunctionCall(part) {
        const toolCall = super.buildToolCallFromFunctionCall(part);
        // Preserve thoughtSignature for function call history
        if (part.functionCall.thoughtSignature || part.thoughtSignature) {
            toolCall.thoughtSignature = part.functionCall.thoughtSignature || part.thoughtSignature;
        }
        return toolCall;
    }

    // Override getRequestParameters to add Gemini 3 specific handling
    getRequestParameters(text, parameters, prompt, cortexRequest) {
        const baseParameters = super.getRequestParameters(text, parameters, prompt, cortexRequest);

        // The vision adapter already emits assistant tool calls, including their
        // signatures. Only normalize tool responses here; reinserting calls
        // duplicates model turns and can replay an earlier call to the same tool.
        if (Array.isArray(baseParameters.contents)) {
            baseParameters.contents = baseParameters.contents.map(content => {
                if (content.role !== 'function') return content;
                return {
                    ...content,
                    role: 'user',
                    parts: content.parts.map(part => {
                        if (!part.functionResponse) return part;
                        const fr = part.functionResponse;
                        let response = fr.response;
                        if (response?.content !== undefined) {
                            try {
                                const parsed = JSON.parse(response.content);
                                response = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
                                    ? parsed : { result: parsed };
                            } catch {
                                response = { output: response.content };
                            }
                        }
                        return { ...part, functionResponse: { ...fr, response } };
                    }),
                };
            }).reduce((turns, content) => {
                // Parallel calls require all matching results in one user turn.
                // Keep ordinary user text and separate model turns intact.
                const previous = turns.at(-1);
                const isToolResult = turn => turn?.role === 'user' && turn.parts.length > 0
                    && turn.parts.every(part => part.functionResponse);
                if (isToolResult(content) && isToolResult(previous)) {
                    previous.parts.push(...content.parts);
                } else {
                    turns.push(content);
                }
                return turns;
            }, []);
        }

        // Add Gemini 3 thinking support
        // Gemini 3 uses thinkingLevel: 'low' or 'high' (instead of thinkingBudget)
        // includeThoughts: true to get thought summaries in response
        let thinkingLevel = parameters?.thinkingLevel ?? parameters?.thinking_level;
        let includeThoughts = parameters?.includeThoughts ?? parameters?.include_thoughts ?? false;

        // Convert reasoningEffort to Gemini 3 thinkingLevel using the model's
        // reasoningEffortMap from config (same pattern as OpenAI reasoning plugins).
        // Flash map: none→minimal, low→low, medium→medium, high→high
        // Pro map:   none→low, low→low, medium→high, high→high (no minimal/medium support)
        const effortModel = this.model.supportedThinkingLevels || this.model.reasoningEffortMap || this.model.metadata?.supportedReasoningEfforts
            ? this.model : { supportedReasoningEfforts: ['minimal', 'low', 'medium', 'high'], reasoningEffortMap: { none: 'low' } };
        const reasoningEffort = parameters?.reasoningEffort ?? this.promptParameters?.reasoningEffort;
        if (reasoningEffort && thinkingLevel === undefined) {
            thinkingLevel = resolveReasoningEffort(effortModel, String(reasoningEffort).toLowerCase()) || 'low';
        }

        // Also check pathway parameters
        if (thinkingLevel === undefined && cortexRequest?.pathway?.thinkingLevel !== undefined) {
            thinkingLevel = cortexRequest.pathway.thinkingLevel;
        } else if (thinkingLevel === undefined && cortexRequest?.pathway?.thinking_level !== undefined) {
            thinkingLevel = cortexRequest.pathway.thinking_level;
        } else if (thinkingLevel === undefined && cortexRequest?.pathway?.reasoningEffort !== undefined) {
            thinkingLevel = resolveReasoningEffort(effortModel, String(cortexRequest.pathway.reasoningEffort).toLowerCase()) || 'low';
        }
        
        if (includeThoughts === false && cortexRequest?.pathway?.includeThoughts !== undefined) {
            includeThoughts = cortexRequest.pathway.includeThoughts;
        } else if (includeThoughts === false && cortexRequest?.pathway?.include_thoughts !== undefined) {
            includeThoughts = cortexRequest.pathway.include_thoughts;
        }

        // Set up thinkingConfig in generationConfig if thinking is enabled
        if (thinkingLevel !== undefined || includeThoughts) {
            if (!baseParameters.generationConfig.thinkingConfig) {
                baseParameters.generationConfig.thinkingConfig = {};
            }
            
            // Set thinkingLevel — valid values depend on model (configured via reasoningEffortMap)
            if (thinkingLevel !== undefined) {
                const level = typeof thinkingLevel === 'string' ? thinkingLevel.toLowerCase() : String(thinkingLevel).toLowerCase();
                const thinkingModel = this.model.supportedThinkingLevels || this.model.reasoningEffortMap || this.model.metadata?.supportedReasoningEfforts
                    ? this.model : { supportedReasoningEfforts: ['minimal', 'low', 'medium', 'high'] };
                baseParameters.generationConfig.thinkingConfig.thinkingLevel = resolveReasoningEffort(thinkingModel, level) || 'low';
            }
            
            // includeThoughts: true to get thought summaries
            if (includeThoughts !== undefined) {
                baseParameters.generationConfig.thinkingConfig.includeThoughts = Boolean(includeThoughts);
            }
        }

        return baseParameters;
    }

    // Override parseResponse to handle thought summaries
    parseResponse(data) {
        // First, let the parent handle the response
        const baseResponse = super.parseResponse(data);
        
        // Check if we have thought summaries in the response
        if (data?.candidates?.[0]?.content?.parts) {
            const parts = data.candidates[0].content.parts;
            let thoughtSummaries = [];
            let hasThoughts = false;

            // Extract thought summaries from parts
            for (const part of parts) {
                if (part.thought && part.text) {
                    // This is a thought summary
                    thoughtSummaries.push(part.text);
                    hasThoughts = true;
                }
            }

            // If we have thought summaries, add them to the response
            if (hasThoughts) {
                // If baseResponse is already a CortexResponse, add thoughts to it
                if (baseResponse && typeof baseResponse === 'object' && baseResponse.constructor && baseResponse.constructor.name === 'CortexResponse') {
                    baseResponse.thoughts = thoughtSummaries;
                    return baseResponse;
                } else {
                    // Create new CortexResponse with thoughts
                    // Preserve the baseResponse text if it's a string
                    const outputText = typeof baseResponse === 'string' ? baseResponse : '';
                    return new CortexResponse({
                        output_text: outputText,
                        thoughts: thoughtSummaries,
                        finishReason: data?.candidates?.[0]?.finishReason === 'STOP' ? 'stop' : 'length',
                        usage: data?.usageMetadata || null,
                        metadata: { model: this.modelName }
                    });
                }
            }
        }

        return baseResponse;
    }

    // Override processStreamEvent to handle thought summaries in streaming
    processStreamEvent(event, requestProgress) {
        const baseProgress = super.processStreamEvent(event, requestProgress);
        
        const eventData = JSON.parse(event.data);
        
        // Initialize thought summaries array if needed
        if (!requestProgress.thoughts) {
            requestProgress.thoughts = [];
        }
        
        // Handle thought summaries in streaming
        if (eventData.candidates?.[0]?.content?.parts) {
            const parts = eventData.candidates[0].content.parts;
            
            for (const part of parts) {
                if (part.thought && part.text) {
                    // This is a thought summary chunk
                    // Accumulate thought summaries
                    if (!requestProgress.thoughts.includes(part.text)) {
                        requestProgress.thoughts.push(part.text);
                    }
                    
                    // Optionally, you could emit thought chunks separately
                    // For now, we'll accumulate them and they'll be available in the final response
                }
            }
        }

        return baseProgress;
    }

    // Override logRequestData to include thought information
    logRequestData(data, responseData, prompt) {
        // Check if responseData is a CortexResponse object with thoughts
        if (responseData && typeof responseData === 'object' && responseData.constructor && responseData.constructor.name === 'CortexResponse') {
            const { length, units } = this.getLength(responseData.output_text || '');
            logger.info(`[response received containing ${length} ${units}]`);
            
            if (responseData.thoughts && responseData.thoughts.length > 0) {
                logger.info(`[response contains ${responseData.thoughts.length} thought summary(ies)]`);
            }
            
            if (responseData.artifacts && responseData.artifacts.length > 0) {
                logger.info(`[response contains ${responseData.artifacts.length} image artifact(s)]`);
            }
            
            return;
        }

        // Fall back to parent implementation for non-CortexResponse objects
        super.logRequestData(data, responseData, prompt);
    }

}

export default Gemini3ReasoningVisionPlugin;
