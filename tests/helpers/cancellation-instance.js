import { requestState } from '../../server/requestState.js';
import { armRequestDeadline } from '../../server/requestCancellation.js';
import { drainPendingMessages } from '../../server/pendingUserMessages.js';
import { queueUserMessage } from '../../server/clientToolCallbacks.js';
import { cancelRequestResolver } from '../../server/resolver.js';
import { subscriptionClient, publishRequestProgressSubscription } from '../../lib/redisSubscription.js';

await subscriptionClient.subscribe('requestCancellation', 'requestProgressSubscriptions');
process.send({ ready: true });
const started = new Set();
process.on('message', async ({ action, requestId, deadline, seq }) => {
    try {
        if (action === 'register') {
            requestState[requestId] = {
                abortRequest() { process.send({ aborted: requestId }); },
                resolver() { started.add(requestId); },
            };
            if (deadline) armRequestDeadline(requestId, deadline);
        } else if (action === 'status') {
            return process.send({ seq, started: started.has(requestId), canceled: !!requestState[requestId]?.canceled });
        } else if (action === 'ownLoop') {
            requestState[requestId] = { acceptsUserMessages: true };
        } else if (action === 'endLoop') {
            delete requestState[requestId];
        } else if (action === 'followUp') {
            const accepted = await queueUserMessage(requestId, 'finish the article', 'draft-id');
            return process.send({ seq, accepted });
        } else if (action === 'drain') {
            return process.send({ seq, count: drainPendingMessages(requestId).length });
        } else if (action === 'cancel') {
            await cancelRequestResolver(null, { requestId }, { requestState });
        } else if (action === 'subscribe') {
            await publishRequestProgressSubscription([requestId]);
        }
        process.send({ seq, hasLocalState: !!requestState[requestId] });
    } catch (error) { process.send({ seq, error: error.message }); }
});
