const coerceTokenCount = (value) => {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
    if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value);
        if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
    return null;
};

const getCachedInputTokens = (usageObj) => coerceTokenCount(
    usageObj.cache_read_input_tokens ??
    usageObj.cacheReadInputTokens ??
    usageObj.cache_read_tokens ??
    usageObj.cachedContentTokenCount ??
    usageObj.cached_content_token_count ??
    usageObj.input_tokens_details?.cached_tokens ??
    usageObj.prompt_tokens_details?.cached_tokens
);

const getOpenAiCachedInputTokens = (usageObj) => coerceTokenCount(
    usageObj.input_tokens_details?.cached_tokens ??
    usageObj.prompt_tokens_details?.cached_tokens
);

export const normalizeUsage = (usage) => {
    if (!usage) return null;

    const usageObj = Array.isArray(usage) ? usage[0] : usage;
    if (!usageObj || typeof usageObj !== 'object') return null;

    const inputTokens = coerceTokenCount(
        usageObj.input_tokens ??
        usageObj.prompt_tokens ??
        usageObj.inputTokenCount ??
        usageObj.inputTokens ??
        usageObj.promptTokenCount ??
        usageObj.prompt_token_count
    );
    const cacheReadInputTokens = getCachedInputTokens(usageObj);
    const cacheWriteInputTokens = coerceTokenCount(
        usageObj.cache_creation_input_tokens ?? usageObj.cacheCreationInputTokens ?? usageObj.cache_creation_tokens
    );
    // Vertex includes cache hits in promptTokenCount. Tool results and model
    // thoughts are separate billable input and output in its usage metadata.
    const geminiPrompt = usageObj.promptTokenCount ?? usageObj.prompt_token_count;
    const toolTokens = coerceTokenCount(usageObj.toolUsePromptTokenCount ?? usageObj.tool_use_prompt_token_count) ?? 0;
    const inclusiveInput = inputTokens == null ? null : inputTokens + toolTokens;
    const includedCache = geminiPrompt != null
        ? (cacheReadInputTokens ?? 0) + (cacheWriteInputTokens ?? 0)
        : getOpenAiCachedInputTokens(usageObj);
    const billableInputTokens = inclusiveInput == null ? null : Math.max(0, inclusiveInput - (includedCache ?? 0));
    const thoughts = coerceTokenCount(usageObj.thoughtsTokenCount ?? usageObj.thoughts_token_count);
    const outputTokens = coerceTokenCount(
        usageObj.output_tokens ??
        usageObj.completion_tokens ??
        usageObj.outputTokenCount ??
        usageObj.outputTokens ??
        usageObj.candidatesTokenCount ??
        usageObj.candidates_token_count
    );
    const billableOutput = outputTokens == null && thoughts == null ? null : (outputTokens ?? 0) + (thoughts ?? 0);
    const explicitTotal = coerceTokenCount(
        usageObj.total_tokens ?? usageObj.totalTokenCount ?? usageObj.total_token_count
    );
    const totalTokens = explicitTotal ?? (
        inclusiveInput != null && billableOutput != null
            ? inclusiveInput + billableOutput
            : null
    );

    const normalized = {
        input_tokens: billableInputTokens,
        output_tokens: billableOutput,
        total_tokens: totalTokens,
        cache_creation_input_tokens: cacheWriteInputTokens,
        cache_read_input_tokens: cacheReadInputTokens
    };

    // Pass through server_tool_use if present (e.g., web_search_requests count)
    if (usageObj.server_tool_use && typeof usageObj.server_tool_use === 'object') {
        normalized.server_tool_use = usageObj.server_tool_use;
    }

    // Remove null/undefined keys
    Object.keys(normalized).forEach((key) => {
        if (normalized[key] == null) {
            delete normalized[key];
        }
    });

    return Object.keys(normalized).length > 0 ? normalized : null;
};
