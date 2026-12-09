import test from 'ava';
import OpenAIReasoningPlugin from '../../../server/plugins/openAiReasoningPlugin.js';
import OpenAIReasoningVisionPlugin from '../../../server/plugins/openAiReasoningVisionPlugin.js';
import Gemini3ReasoningVisionPlugin from '../../../server/plugins/gemini3ReasoningVisionPlugin.js';
import KimiChatPlugin from '../../../server/plugins/kimiChatPlugin.js';
import Claude4VertexPlugin from '../../../server/plugins/claude4VertexPlugin.js';
import { Prompt } from '../../../server/prompt.js';

const pathway = { name: 'effort-test', prompt: [new Prompt({ messages: [{ role: 'user', content: '{{text}}' }] })] };
const capped = { name: 'test', maxTokenLength: 32768, maxReturnTokens: 1024, metadata: { supportedReasoningEfforts: ['minimal', 'low', 'medium', 'high'] }, reasoningEffortMap: { none: 'minimal', xhigh: 'high' } };
for (const Plugin of [OpenAIReasoningPlugin, OpenAIReasoningVisionPlugin, KimiChatPlugin]) {
    for (const [input, expected] of [['minimal', 'minimal'], ['xhigh', 'high'], ['max', 'high']]) {
        test(`${Plugin.name} sends ${input} as ${expected}`, async t => {
            const plugin = new Plugin(pathway, capped);
            const request = await plugin.getRequestParameters('OK', { reasoningEffort: input }, plugin.pathwayPrompt[0]);
            t.is(request.reasoning_effort, expected);
        });
    }
}
for (const input of ['xhigh', 'max']) {
    test(`Gemini maps ${input} to high`, async t => {
        const plugin = new Gemini3ReasoningVisionPlugin(pathway, capped);
        const request = await plugin.getRequestParameters('OK', { reasoningEffort: input }, plugin.pathwayPrompt[0]);
        t.is(request.generationConfig.thinkingConfig.thinkingLevel, 'high');
    });
    test(`Claude adaptive maps ${input} to max`, async t => {
        const plugin = new Claude4VertexPlugin(pathway, { ...capped, metadata: { supportedReasoningEfforts: ['none', 'low', 'medium', 'high', 'max'] }, reasoningEffortMap: { xhigh: 'max' } });
        const request = await plugin.getRequestParameters('OK', { reasoningEffort: input }, plugin.pathwayPrompt[0]);
        t.is(request.output_config.effort, 'max');
    });
}
test('Claude token-budget max uses configured highest budget', async t => {
    const plugin = new Claude4VertexPlugin(pathway, { name: 'test', maxTokenLength: 131072, maxReturnTokens: 131072, budgetTokensMap: { low: 1024, high: 16384, xhigh: 65536 } });
    const request = await plugin.getRequestParameters('OK', { reasoningEffort: 'max' }, plugin.pathwayPrompt[0]);
    t.is(request.thinking.budget_tokens, 65536);
});
