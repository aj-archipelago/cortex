import test from 'ava';
import sinon from 'sinon';
import dns from 'node:dns/promises';
import browserTool from '../../../pathways/system/entity/tools/sys_tool_browser.js';
import { config } from '../../../config.js';

test.serial('browser tool forwards screenshot choice and preserves partial failures', async t => {
    const dnsStub = sinon.stub(dns, 'lookup').resolves([{ address: '93.184.216.34', family: 4 }]);
    t.teardown(() => dnsStub.restore());
    const get = sinon.stub(config, 'get');
    get.withArgs('browserServiceUrl').returns('https://browser.example');
    const fetchStub = sinon.stub(globalThis, 'fetch').resolves({
        ok: true,
        json: async () => ({ url: 'https://example.com', text: 'Page text', error: 'Screenshot unavailable' }),
    });
    t.teardown(() => { get.restore(); fetchStub.restore(); });
    const resolver = {};
    const result = JSON.parse(await browserTool.executePathway({ args: { url: 'https://example.com?a=1&b=2', takeScreenshot: false }, resolver }));
    const url = new URL(fetchStub.firstCall.args[0]);
    t.is(url.origin, 'https://browser.example');
    t.is(url.searchParams.get('url'), 'https://example.com?a=1&b=2');
    t.is(url.searchParams.get('take_screenshot'), 'false');
    t.is(result.value[0].content, 'Page text');
    t.is(result.value[0].error, 'Screenshot unavailable');
});

test.serial('browser tool fails explicitly when destination is rejected', async t => {
    const dnsStub = sinon.stub(dns, 'lookup').resolves([{ address: '93.184.216.34', family: 4 }]);
    t.teardown(() => dnsStub.restore());
    const get = sinon.stub(config, 'get');
    get.withArgs('browserServiceUrl').returns('https://browser.example');
    const fetchStub = sinon.stub(globalThis, 'fetch').resolves({ ok: false, status: 400, statusText: 'Bad Request' });
    t.teardown(() => { get.restore(); fetchStub.restore(); });
    await t.throwsAsync(() => browserTool.executePathway({ args: { url: 'https://example.com' }, resolver: {} }), { message: /400/ });
});
