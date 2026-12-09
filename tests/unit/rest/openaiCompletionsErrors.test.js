import test from 'ava';
import { registerOpenAICompletionsRoute } from '../../../server/rest/openaiCompletionsRoute.js';
import OpenAIResponsesPlugin from '../../../server/plugins/openAiResponsesPlugin.js';
import pubsub from '../../../server/pubsub.js';
import { requestState } from '../../../server/requestState.js';

const pathwayName = 'test_completion';

function createRoute(singleResult, route = '/v1/chat/completions', checkVariables) {
    const handlers = new Map();
    const pathway = {
        typeDef: () => ({ restDefinition: [
            { name: 'messages', type: '[MultiMessage]' },
            { name: 'text', type: 'String' },
            { name: 'stream', type: 'Boolean' },
        ] }),
    };
    registerOpenAICompletionsRoute(
        { post: (path, handler) => handlers.set(path, handler) },
        { [pathwayName]: pathway },
        { test: pathwayName },
        { test: pathwayName },
        { executeOperation: async ({ variables }) => {
            checkVariables?.(variables);
            return { body: { singleResult } };
        } },
    );
    return handlers.get(route);
}

function createResponse() {
    return {
        statusCode: 200,
        body: null,
        headers: {},
        writes: [],
        writableEnded: false,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; this.writableEnded = true; return this; },
        setHeader(name, value) { this.headers[name] = value; },
        flushHeaders() {},
        write(chunk) { this.writes.push(chunk); },
        end() { this.writableEnded = true; },
    };
}

for (const route of ['/v1/chat/completions', '/v1/completions']) {
    test(`${route} requests a synchronous result when stream is omitted or false`, async t => {
        const observed = [];
        const handler = createRoute({ data: { [pathwayName]: { result: 'ready' } } },
            route, variables => observed.push(variables.stream));
        for (const options of [{}, { stream: false }]) {
            const res = createResponse();
            await handler({ body: { model: 'test', ...options } }, res);
            const choice = res.body.choices[0];
            t.is(choice.message?.content ?? choice.text, 'ready');
        }
        t.deepEqual(observed, [false, false]);
    });

    test(`${route} returns a JSON error for failed pathway execution`, async t => {
        const handler = createRoute({ data: { [pathwayName]: {
            result: null, resultData: '{}', errors: ['Invalid tool_choice supplied to provider'],
        } } }, route);
        const res = createResponse();
        await handler({ body: { model: 'test', stream: false } }, res);
        t.is(res.statusCode, 502);
        t.deepEqual(res.body, { error: {
            message: 'Invalid tool_choice supplied to provider',
            type: 'server_error',
            code: 'pathway_execution_failed',
        } });
        t.is(res.body.choices, undefined);
    });

    test(`${route} rejects GraphQL errors before opening an SSE stream`, async t => {
        const handler = createRoute({ errors: [{ message: 'Invalid GraphQL input' }] }, route, variables => t.true(variables.stream));
        const res = createResponse();
        await handler({ body: { model: 'test', stream: true } }, res);
        t.is(res.statusCode, 502);
        t.is(res.body.error.message, 'Invalid GraphQL input');
        t.is(res.headers['Content-Type'], undefined);
    });
}

test('a successful tool call with empty text remains a successful chat completion', async t => {
    const toolCalls = [{ id: 'call_1', type: 'function', function: { name: 'search', arguments: '{}' } }];
    const handler = createRoute({ data: { [pathwayName]: {
        result: '', resultData: JSON.stringify({ toolCalls, finishReason: 'tool_calls' }), errors: [],
    } } });
    const res = createResponse();
    await handler({ body: { model: 'test', stream: false } }, res);
    t.is(res.statusCode, 200);
    t.is(res.body.choices[0].message.content, '');
    t.deepEqual(res.body.choices[0].message.tool_calls, toolCalls);
    t.is(res.body.choices[0].finish_reason, 'tool_calls');
});

test.serial('Responses tool streams emit each argument once and finish with tool_calls', async t => {
    const requestId = 'named-tool-stream-regression';
    requestState[requestId] = { resolver: () => {}, args: {} };
    const handler = createRoute({ data: { [pathwayName]: { result: requestId } } });
    const res = createResponse();
    const plugin = new OpenAIResponsesPlugin({ name: pathwayName }, { name: 'test-responses' });
    plugin.requestId = requestId;
    const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'search', arguments: '' };
    const args = '{"marker":"ok"}';
    const events = [
        { type: 'response.output_item.added', output_index: 0, item },
        { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"marker":' },
        { type: 'response.function_call_arguments.delta', output_index: 0, delta: '"ok"}' },
        { type: 'response.function_call_arguments.done', output_index: 0, arguments: args },
        { type: 'response.output_item.done', output_index: 0, item: { ...item, arguments: args } },
        { type: 'response.output_text.delta', delta: 'Done.' },
        { type: 'response.completed', response: { output: [{ ...item, arguments: args }] } },
    ];
    try {
        await handler({ body: { model: 'test', stream: true } }, res);
        for (const event of events) {
            t.false(res.writableEnded, event.type);
            const progress = plugin.processStreamEvent({ data: JSON.stringify(event) }, { requestId, progress: 0 });
            await pubsub.publish('REQUEST_PROGRESS', { requestProgress: progress });
        }
        const payloads = res.writes.join('').split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6));
        t.is(payloads.filter(payload => payload === '[DONE]').length, 1);
        const choices = payloads.filter(payload => payload !== '[DONE]').map(payload => JSON.parse(payload).choices[0]);
        const toolDeltas = choices.flatMap(choice => choice.delta?.tool_calls || []);
        t.is(toolDeltas.map(call => call.function?.name || '').join(''), 'search');
        t.is(toolDeltas.map(call => call.function?.arguments || '').join(''), args);
        t.deepEqual(choices.map(choice => choice.finish_reason).filter(Boolean), ['tool_calls']);
        const contentDeltas = choices.filter(choice => choice.delta?.content !== undefined);
        t.deepEqual(contentDeltas.map(choice => choice.delta.content), ['Done.']);
        t.true(contentDeltas.every(choice => choice.delta.tool_calls === undefined));
        t.true(res.writableEnded);
    } finally {
        delete requestState[requestId];
    }
});

for (const [finishReason, finalDelta, expectedText] of [
    ['stop', { content: 'world' }, 'Hello world'],
    ['length', {}, 'Hello '],
]) {
    test.serial(`text streams preserve ${finishReason} and emit one terminal chunk`, async t => {
        const requestId = `text-stream-${finishReason}`;
        requestState[requestId] = { resolver: () => {}, args: {} };
        const handler = createRoute({ data: { [pathwayName]: { result: requestId } } });
        const res = createResponse();
        try {
            await handler({ body: { model: 'test', stream: true } }, res);
            for (const [delta, reason] of [[{ content: 'Hello ' }, null], [finalDelta, finishReason]]) {
                await pubsub.publish('REQUEST_PROGRESS', { requestProgress: {
                    requestId, progress: reason ? 1 : 0,
                    data: JSON.stringify({ choices: [{ delta, finish_reason: reason }] }),
                } });
            }
            const payloads = res.writes.join('').split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6));
            t.is(payloads.filter(payload => payload === '[DONE]').length, 1);
            const choices = payloads.filter(payload => payload !== '[DONE]').map(payload => JSON.parse(payload).choices[0]);
            t.is(choices.map(choice => choice.delta.content || '').join(''), expectedText);
            t.deepEqual(choices.map(choice => choice.finish_reason).filter(Boolean), [finishReason]);
            t.true(res.writableEnded);
        } finally {
            delete requestState[requestId];
        }
    });
}
