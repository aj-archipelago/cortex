import test from 'ava';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const probe = fileURLToPath(new URL('../../fixtures/requestRetention.mjs', import.meta.url));
const soak = process.env.CORTEX_LIFECYCLE_SOAK === '1';

for (const [mode, count] of soak ? [['soak', 40000]] : [['async', 2000], ['provider', 1000], ['provider-root', 2000]]) {
    test.serial(`forced GC: ${count} ${mode} requests release their resolver, payload and signal graphs`, async t => {
        t.timeout(180000);
        const { stdout } = await exec(process.execPath, ['--expose-gc', '--max-old-space-size=512', probe, mode, String(count)],
            { timeout: 170000, maxBuffer: 1024 * 1024 });
        const result = JSON.parse(stdout.split('\n').find(line => line.startsWith('RETENTION_RESULT=')).slice(17));
        t.log(JSON.stringify(result));
        t.is(result.runtime, process.version);
        for (const sample of result.samples) {
            t.is(sample.requestEntries, sample.heldRoot ? 1 : 0);
            t.is(sample.requestOwners, sample.heldRoot ? 1 : 0);
            t.is(sample.abortHooks, 0);
            t.is(sample.reachableObjects, 0, 'completed payloads/resolvers/signals must be collectable');
        }
        // Warm the replay cache and JIT before assessing a sustained trend.
        const heaps = result.samples.slice(1).map(sample => sample.heapUsed);
        t.true(Math.max(...heaps) - Math.min(...heaps) < 12 * 1024 * 1024,
            'post-GC heap must plateau after warmup');
    });
}
