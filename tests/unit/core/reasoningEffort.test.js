import test from 'ava';
import { getReasoningEffortLevels, getCatalogReasoningMetadata, resolveReasoningEffort, isCatalogReasoningEffort } from '../../../lib/reasoningEffort.js';
import { validateEntityPreferences } from '../../../lib/entityPreferences.js';

const six = { metadata: { supportedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'] } };
const capped = { metadata: { supportedReasoningEfforts: ['low', 'medium', 'high'] }, reasoningEffortMap: { xhigh: 'high' } };

test('configured levels survive; familiar over-cap levels clamp without dropping to low', t => {
    for (const effort of six.metadata.supportedReasoningEfforts) t.is(resolveReasoningEffort(six, effort), effort);
    for (const effort of ['high', 'xhigh', 'max']) t.is(resolveReasoningEffort(capped, effort), 'high');
    t.is(resolveReasoningEffort(capped, 'none'), 'low');
    t.is(resolveReasoningEffort(capped, 'typo'), null);
    t.is(resolveReasoningEffort(capped, {}), null);
});

test('metadata can introduce levels and order without a code whitelist', t => {
    const model = { supportedReasoningEfforts: ['ultra', 'high', 'ultra'], reasoningEffortMap: { turbo: 'ultra' } };
    t.deepEqual(getReasoningEffortLevels(model), ['ultra', 'high']);
    t.is(resolveReasoningEffort(model, 'ultra'), 'ultra');
    t.is(resolveReasoningEffort(model, 'turbo'), 'ultra');
    t.true(isCatalogReasoningEffort('ultra', { model }));
    t.deepEqual(validateEntityPreferences({ reasoningEffort: 'ultra' }, undefined, effort => isCatalogReasoningEffort(effort, { model })), { reasoningEffort: 'ultra' });
    t.throws(() => validateEntityPreferences({ reasoningEffort: 'typo' }, undefined, effort => isCatalogReasoningEffort(effort, { model })), { message: 'Invalid reasoning effort' });
});

test('legacy maps publish actual outputs, budget adapters keep their input levels', t => {
    const model = { reasoningEffortMap: { none: 'minimal', low: 'low', high: 'high', xhigh: 'high' } };
    t.deepEqual(getReasoningEffortLevels(model), ['minimal', 'low', 'high']);
    t.is(resolveReasoningEffort(model, 'minimal'), 'minimal');
    const budget = { budgetTokensMap: { low: 1024, high: 16384, xhigh: 65536 } };
    t.is(resolveReasoningEffort(budget, 'max'), 'xhigh');
    t.is(resolveReasoningEffort(budget, 'none'), 'none');
    t.is(resolveReasoningEffort({ supportedReasoningEfforts: ['medium'] }, 'max'), 'medium');
});

test('empty capability disables effort, malformed maps never enter public metadata', t => {
    t.deepEqual(getReasoningEffortLevels({ supportedReasoningEfforts: [] }), []);
    t.is(resolveReasoningEffort({ supportedReasoningEfforts: [] }, 'high'), null);
    t.deepEqual(getCatalogReasoningMetadata({ supportedReasoningEfforts: ['max', 42, ''], reasoningEffortMap: { high: { secret: 'value' }, max: 'max', url: 'https://example.com' } }), { supportedReasoningEfforts: ['max'], reasoningEffortMap: { max: 'max' } });
});

test('group capability is the union and mapping happens per selected member', t => {
    const models = { six, capped };
    const groups = { group: { members: ['six', 'capped', 'missing', 'group'] } };
    const metadata = getCatalogReasoningMetadata(groups.group, models, groups);
    t.deepEqual(metadata.supportedReasoningEfforts, six.metadata.supportedReasoningEfforts);
    t.is(resolveReasoningEffort(metadata, 'max'), 'max');
    t.is(resolveReasoningEffort(capped, 'max'), 'high');
    t.is(resolveReasoningEffort(six, 'max'), 'max');
});

test('clearing a saved effort is supported for models without a thinking control', t => {
    t.deepEqual(validateEntityPreferences({ reasoningEffort: null }), { reasoningEffort: null });
});
