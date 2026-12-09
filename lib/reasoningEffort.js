// Browser-safe contract, also used by Concierge's model controls. The order is for
// compatibility mapping, not a whitelist: metadata can introduce new levels.
export const LEGACY_REASONING_EFFORTS = Object.freeze(['none', 'low', 'medium', 'high']);
export const REASONING_EFFORT_ORDER = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export const isReasoningEffortName = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(value);

const uniqueLevels = values => [...new Set(values.filter(isReasoningEffortName))];

export function getReasoningEffortMap(model) {
    const source = model?.reasoningEffortMap || model?.metadata?.reasoningEffortMap || {};
    return Object.fromEntries(Object.entries(source).filter(([from, to]) =>
        isReasoningEffortName(from) && isReasoningEffortName(to)));
}

export function getReasoningEffortLevels(model) {
    const configured = model?.supportedReasoningEfforts ?? model?.metadata?.supportedReasoningEfforts;
    if (Array.isArray(configured)) return uniqueLevels(configured);
    if (Array.isArray(model?.supportedThinkingLevels)) return uniqueLevels(model.supportedThinkingLevels);
    const mapped = Object.values(getReasoningEffortMap(model));
    if (mapped.length) return uniqueLevels(mapped);
    if (model?.budgetTokensMap) return uniqueLevels(['none', ...Object.keys(model.budgetTokensMap)]);
    return [...LEGACY_REASONING_EFFORTS];
}

export function getDefaultReasoningEffort(model) {
    const effort = model?.metadata?.defaultReasoningEffort;
    return effort && getReasoningEffortLevels(model).includes(effort) ? effort : null;
}

// Explicit aliases win. Otherwise retain exact configured values, then clamp
// familiar levels to the nearest supported lower level (or the model's minimum).
// Unknown strings never silently become a different effort.
export function resolveReasoningEffort(model, value) {
    if (!isReasoningEffortName(value)) return null;
    const levels = getReasoningEffortLevels(model);
    const map = getReasoningEffortMap(model);
    if (Object.hasOwn(map, value)) return levels.includes(map[value]) ? map[value] : null;
    if (levels.includes(value)) return value;
    const rank = REASONING_EFFORT_ORDER.indexOf(value);
    if (rank < 0) return null;
    const ranked = levels.filter(level => REASONING_EFFORT_ORDER.includes(level))
        .sort((a, b) => REASONING_EFFORT_ORDER.indexOf(a) - REASONING_EFFORT_ORDER.indexOf(b));
    return ranked.filter(level => REASONING_EFFORT_ORDER.indexOf(level) <= rank).at(-1) || ranked[0] || null;
}

export function getCatalogReasoningMetadata(model, models = {}, groups = {}, seen = new Set()) {
    const explicit = model?.supportedReasoningEfforts ?? model?.metadata?.supportedReasoningEfforts;
    let levels = getReasoningEffortLevels(model);
    if (!Array.isArray(explicit) && Array.isArray(model?.members)) {
        levels = uniqueLevels(model.members.flatMap(id => {
            if (seen.has(id)) return [];
            const member = models[id] || groups[id];
            return member ? getCatalogReasoningMetadata(member, models, groups, new Set([...seen, id])).supportedReasoningEfforts : [];
        }));
        levels.sort((a, b) => {
            const rank = level => REASONING_EFFORT_ORDER.indexOf(level) < 0 ? Infinity : REASONING_EFFORT_ORDER.indexOf(level);
            return rank(a) - rank(b);
        });
    }
    const defaultReasoningEffort = getDefaultReasoningEffort(model);
    return {
        supportedReasoningEfforts: levels,
        reasoningEffortMap: getReasoningEffortMap(model),
        ...(defaultReasoningEffort && { defaultReasoningEffort }),
    };
}

export function isCatalogReasoningEffort(value, models = {}, groups = {}) {
    return [...Object.values(models), ...Object.values(groups)].some(model =>
        resolveReasoningEffort(getCatalogReasoningMetadata(model, models, groups), value) !== null);
}
