import { subscriptionClient, publisherClient, publishRequestCancellation, publishRequestProgress, publishRequestProgressSubscription } from '../../lib/redisSubscription.js';
import { bindRequestAdmission, armRequestDeadline, cancelLocalRequest } from '../../server/requestCancellation.js';
import { requestState, getRequestStateStats, prunePendingRequests } from '../../server/requestState.js';
import pubsub from '../../server/pubsub.js';

await subscriptionClient.subscribe('requestCancellation', 'requestProgress', 'requestProgressSubscriptions');
let executions = 0;
let resumeStartup;
await pubsub.subscribe('REQUEST_PROGRESS', ({ requestProgress }) => process.send({ progress: requestProgress }));
process.on('message', async ({ id, command, requestId, deadline }) => {
    if (command === 'register') {
        requestState[requestId] = { abortRequest: () => process.send({ aborted: requestId }) };
        bindRequestAdmission(requestId, async () => process.send({ released: requestId }), 30000);
    } else if (command === 'complete') {
        requestState[requestId] ||= {};
        requestState[requestId].useRedis = true;
        await publishRequestProgress({ requestId, progress: 1, data: '', info: '' });
    } else if (command === 'cancel') {
        await publishRequestCancellation(requestId);
    } else if (command === 'registerResult') {
        const { PathwayResolver } = await import('../../server/pathwayResolver.js');
        const { mockConfig, mockModelEndpoints } = await import('../helpers/mocks.js');
        const args = { async: true };
        const resolver = new PathwayResolver({ config: mockConfig, endpoints: mockModelEndpoints, args,
            pathway: { name: 'redis_lifecycle', model: 'testModel', prompt: [], timeout: 2,
                executePathway: async () => { executions++; return `output-${requestId}`; } } });
        resolver.requestId = requestId;
        await resolver.resolve(args);
        if (deadline) armRequestDeadline(requestId, Date.now() + 60000);
    } else if (command === 'delayStartup') {
        const originalGet = publisherClient.get;
        publisherClient.get = async function (...args) {
            publisherClient.get = originalGet;
            await new Promise(resolve => { resumeStartup = resolve; process.send({ startupWaiting: requestId }); });
            return originalGet.apply(this, args);
        };
    } else if (command === 'resumeStartup') {
        resumeStartup();
    } else if (command === 'cancelLocal') {
        cancelLocalRequest(requestId);
    } else if (command === 'expirePending') {
        prunePendingRequests(Date.now() + 21 * 60 * 1000);
    } else if (command === 'subscribe') {
        await publishRequestProgressSubscription([requestId]);
    } else if (command === 'stats') {
        process.send({ id, results: { ...getRequestStateStats(), executions } });
        return;
    }
    process.send({ id, results: true });
});
process.send({ ready: true });
