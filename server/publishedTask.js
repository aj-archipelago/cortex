import { createHash, createHmac, pbkdf2, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { getEntityStore } from '../lib/MongoEntityStore.js';

const deriveKey = promisify(pbkdf2);
const hash = (parts) =>
    createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export async function resolvePublishedTask(
    args,
    context,
    {
        store = getEntityStore(),
        fetchImpl = fetch,
        pause = delay,
        pathwayManager,
        callback = process.env.CONCIERGE_AGENT_TOOLS_URL,
    } = {},
) {
    if (!store.isConfigured()) return null;
    const id = hash([args.userId.toLowerCase(), args.pathwayName]);
    const binding = await store.findTaskPublication(id);
    if (!binding) return null;
    // Public Task invocation uses the same HTTP gateway and middleware as the Workspace API.
    if (!context?.req) throw new Error('Published Tasks require the HTTP API');
    if (!callback) throw new Error('Published Task service is unavailable');
    const url = new URL(callback);
    const requestId = args.taskRequestId ?? randomUUID();
    if (
        !/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(
            requestId,
        )
    )
        throw new Error('taskRequestId must be a random UUID v4');
    const promptNames = args.promptNames || [];
    // Read the actual published prompt names, including their original order.
    // A Workspace may contain unsaved edits since its last publication.
    let selected = [];
    if (promptNames.length) {
        const pathways = await pathwayManager.getLatestPathways();
        const publisher = args.userId.toLowerCase();
        const namespace = Object.hasOwn(pathways, publisher)
            ? pathways[publisher]
            : {};
        const legacy =
            Object.hasOwn(namespace, args.pathwayName) &&
            namespace[args.pathwayName];
        const names = legacy
            ? (await pathwayManager.getPathways(legacy)).map((p) => p.name)
            : [args.pathwayName];
        selected = promptNames.includes('*')
            ? names
            : names.filter((name) => promptNames.includes(name));
        if (!selected.length)
            throw new Error('No matching prompt names in the published Task');
    }
    const headers = context?.req?.headers || {};
    const caller = [
        headers['ocp-apim-subscription-key'] ||
            context?.req?.query?.['subscription-key'] ||
            '',
        context?.req?.cortexApiKeyId ||
            headers['cortex-api-key'] ||
            context?.req?.query?.['cortex-api-key'] ||
            headers.authorization ||
            headers['x-api-key'] ||
            '',
    ];
    const disconnected = new AbortController();
    const onClose = () => disconnected.abort();
    context?.res?.once('close', onClose);
    try {
        // Derive the caller's receipt key once per HTTP request. All named
        // runs and internal status polls reuse it without forwarding credentials.
        const receiptKey = await deriveKey(
            JSON.stringify(caller),
            JSON.stringify([binding.bridgeToken, requestId]),
            600000,
            32,
            'sha256',
        );
        const call = async (action, promptName, slot) => {
            const receipt = createHmac('sha256', receiptKey)
                .update(JSON.stringify([promptName, slot]))
                .digest('hex');
            const response = await fetchImpl(url, {
                method: 'POST',
                redirect: 'error',
                signal: AbortSignal.any([
                    disconnected.signal,
                    AbortSignal.timeout(20000),
                ]),
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${binding.bridgeToken}`,
                    'x-task-endpoint': id,
                },
                body: JSON.stringify({
                    action,
                    receipt,
                    text: args.text ?? '',
                    promptNames: promptName === null ? [] : [promptName],
                }),
            });
            if (!response.ok)
                throw new Error(
                    `Published Task service returned HTTP ${response.status}`,
                );
            return response.json();
        };
        const started = Date.now();
        const names = promptNames.length ? selected : [null];
        let runs = await Promise.all(
            names.map((name, i) => call('start', name, i)),
        );
        const active = (run) => ['pending', 'in_progress'].includes(run.status);
        const check = () => {
            if (
                runs.some(
                    (run) =>
                        !active(run) &&
                        (run.status !== 'completed' ||
                            typeof run.result !== 'string'),
                )
            )
                throw new Error('Published Task invocation failed');
        };
        check();
        while (
            runs.some(active) &&
            args.waitForTask !== false &&
            Date.now() - started < 20 * 60 * 1000
        ) {
            await pause(
                Math.min(5000, 500 + (Date.now() - started) / 5),
                undefined,
                { signal: disconnected.signal },
            );
            runs = await Promise.all(
                runs.map((run, i) =>
                    active(run) ? call('status', names[i], i) : run,
                ),
            );
            check();
        }
        const pending = runs.some(active);
        const resultData = JSON.stringify({
            taskRequestId: requestId,
            status: pending ? 'in_progress' : 'completed',
        });
        if (pending)
            return {
                result: null,
                resultData,
                contextId: requestId,
                tool: 'executeWorkspace',
                warnings: [],
                errors:
                    args.waitForTask === false
                        ? []
                        : [
                              `Task is still running. Repeat the same call with taskRequestId ${requestId}.`,
                          ],
            };
        const result = promptNames.length
            ? JSON.stringify(
                  selected.map((promptName, i) => ({
                      promptName,
                      result: runs[i].result,
                      resultData: null,
                      warnings: [],
                      errors: [],
                  })),
              )
            : runs[0].result;
        return {
            result,
            resultData,
            contextId: requestId,
            tool: 'executeWorkspace',
            warnings: [],
            errors: [],
        };
    } finally {
        context?.res?.off('close', onClose);
    }
}
