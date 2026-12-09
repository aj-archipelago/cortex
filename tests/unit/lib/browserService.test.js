import test from 'ava';
import { createBrowserService, validatePublicWebUrl } from '../../../lib/browserService.js';

const options = { baseUrl: 'http://172.21.24.5:8080', resourceId: '/test', jinaApiKey: 'test-key' };
const args = { url: 'https://public.example/article' };
const page = () => ({ ok: true, json: async () => ({ url: args.url, text: 'Article', error: null }) });
const disconnected = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });

test('a changed ACI address is retried once and reused without waiting on later lookups', async t => {
    const calls = [];
    let release;
    const discovery = new Promise(resolve => { release = resolve; });
    const read = createBrowserService({ validateUrl: async () => {}, resolveContainer: () => discovery,
        fetchPage: async url => { calls.push(url); if (url.includes('172.21.24.5')) { release('172.21.24.4'); throw disconnected(); } return page(); },
    });
    t.is((await read(args, options)).text, 'Article');
    t.is((await read(args, options)).text, 'Article');
    t.is(calls.length, 3);
    t.true(calls.slice(1).every(url => url.startsWith('http://172.21.24.4:8080/')));
    t.false(calls.some(url => url.includes('jina')));
});

test('transport failure falls back in the same call and opens a temporary circuit', async t => {
    let time = 0, browserCalls = 0, fallbackCalls = 0;
    const read = createBrowserService({ now: () => time, validateUrl: async () => {},
        fetchPage: async (url, request) => {
            t.truthy(request.signal); t.truthy(request.dispatcher);
            if (!url.startsWith('https://r.jina.ai/')) { browserCalls++; throw disconnected(); }
            fallbackCalls++; return { ok: true, text: async () => 'Recovered article' };
        },
    });
    const config = { ...options, resourceId: null };
    const result = await read({ ...args, takeScreenshot: true }, config);
    t.is(result.source, 'jina'); t.regex(result.error, /no screenshot/);
    await read(args, config);
    t.is(browserCalls, 1); t.is(fallbackCalls, 2);
    time = 31000; await read(args, config);
    t.is(browserCalls, 2);
});

for (const status of [400, 401, 403, 404, 429]) {
    test(`HTTP ${status} from the helper is not bypassed via fallback`, async t => {
        let calls = 0;
        const read = createBrowserService({ validateUrl: async () => {}, fetchPage: async () => { calls++; return { ok: false, status }; } });
        await t.throwsAsync(read(args, { ...options, resourceId: null }), { message: new RegExp(String(status)) });
        t.is(calls, 1);
    });
}

test('application partial errors and certificate failures never trigger fallback', async t => {
    let calls = 0;
    const read = createBrowserService({ validateUrl: async () => {}, fetchPage: async () => {
        calls++; return { ok: true, json: async () => ({ text: '', error: 'ERR_CERT_DATE_INVALID' }) };
    } });
    t.is((await read(args, { ...options, resourceId: null })).error, 'ERR_CERT_DATE_INVALID');
    t.is(calls, 1);
    const brokenTls = createBrowserService({ validateUrl: async () => {}, fetchPage: async () => {
        throw Object.assign(new Error('TLS rejected'), { cause: { code: 'CERT_HAS_EXPIRED' } });
    } });
    await t.throwsAsync(brokenTls(args, { ...options, resourceId: null }), { message: 'TLS rejected' });
});

test('the real helper HTTP 502 certificate response is not retried through another provider', async t => {
    const calls = [];
    const rejected = { url: 'https://expired.badssl.com/', text: '', error: 'Page.goto: net::ERR_CERT_DATE_INVALID' };
    const read = createBrowserService({ validateUrl: async () => {}, fetchPage: async url => {
        calls.push(url);
        if (url.startsWith('https://r.jina.ai/')) return { ok: true, text: async () => 'Unsafe fallback' };
        return { ok: false, status: 502, json: async () => rejected };
    } });
    t.deepEqual(await read({ url: rejected.url }, { ...options, resourceId: null }), rejected);
    t.is(calls.length, 1);
});

test('a helper process failure still permits availability fallback', async t => {
    const calls = [];
    const read = createBrowserService({ validateUrl: async () => {}, fetchPage: async url => {
        calls.push(url);
        if (url.startsWith('https://r.jina.ai/')) return { ok: true, text: async () => 'Recovered text' };
        return { ok: false, status: 502, json: async () => ({ text: '', error: 'Browser process failed.', code: 'BROWSER_PROCESS_FAILED' }) };
    } });
    t.is((await read(args, { ...options, resourceId: null })).text, 'Recovered text');
    t.is(calls.length, 2);
});

test('public URL validation rejects private, mixed DNS, credentials, and transition addresses', async t => {
    const publicDns = async () => [{ address: '93.184.216.34' }];
    for (const url of ['file:///tmp/a', 'http://localhost', 'http://x.internal', 'https://user:pass@public.example', 'http://public.example:22', 'https://public.example/has space']) {
        await t.throwsAsync(validatePublicWebUrl(url, publicDns), { code: 'UNSAFE_DESTINATION' });
    }
    for (const address of ['127.0.0.1', '10.0.0.1', '172.21.24.4', '169.254.169.254', '168.63.129.16', '::1', '::ffff:127.0.0.1', '2002:7f00:1::']) {
        await t.throwsAsync(validatePublicWebUrl(args.url, async () => [{ address }]), { code: 'UNSAFE_DESTINATION' });
    }
    await t.throwsAsync(validatePublicWebUrl(args.url, async () => [{ address: '93.184.216.34' }, { address: '10.0.0.1' }]), { code: 'UNSAFE_DESTINATION' });
    t.is((await validatePublicWebUrl(args.url, publicDns)).href, args.url);
});

test('discovery errors preserve the configured endpoint and expose no credential or destination', async t => {
    const warnings = [];
    const read = createBrowserService({ validateUrl: async () => {}, warn: entry => warnings.push(entry),
        resolveContainer: async () => { throw Object.assign(new Error('secret URL and token'), { status: 403 }); },
        fetchPage: async () => page(),
    });
    t.is((await read(args, options)).text, 'Article');
    await new Promise(resolve => setImmediate(resolve));
    t.false(JSON.stringify(warnings).includes('secret'));
});


test('the browser request deadline permits text fallback, while explicit cancellation does not', async t => {
    for (const name of ['TimeoutError', 'AbortError']) {
        let fallbacks = 0;
        const read = createBrowserService({ validateUrl: async () => {}, fetchPage: async url => {
            if (url.startsWith('https://r.jina.ai/')) { fallbacks++; return { ok: true, text: async () => 'Recovered text' }; }
            throw new DOMException('request ended', name);
        } });
        if (name === 'TimeoutError') t.is((await read(args, { ...options, resourceId: null })).text, 'Recovered text');
        else await t.throwsAsync(read(args, { ...options, resourceId: null }), { name: 'AbortError' });
        t.is(fallbacks, name === 'TimeoutError' ? 1 : 0);
    }
});

test.serial('browser and Jina retain OCR and qualify a failed archive scan viewer', async t => {
    const { default: dns } = await import('node:dns/promises');
    const { config } = await import('../../../config.js');
    const fixture = 'Catalogue record and OCR. Unable to open [object Object]: HTTP 502 attempting to load TileSource';
    const keys = ['browserServiceUrl', 'browserServiceResourceId', 'jinaApiKey'];
    const previous = keys.map(key => config.get(key));
    const lookup = dns.lookup;
    const fetchPage = globalThis.fetch;
    t.teardown(() => {
        dns.lookup = lookup;
        globalThis.fetch = fetchPage;
        keys.forEach((key, index) => config.set(key, previous[index]));
    });
    config.set('browserServiceUrl', 'http://fixture.test/');
    config.set('browserServiceResourceId', '');
    config.set('jinaApiKey', 'test');
    dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
    globalThis.fetch = async url => new URL(url).origin === 'https://r.jina.ai'
        ? new Response(fixture)
        : Response.json({ url: args.url, text: fixture });
    for (const name of ['sys_tool_browser', 'sys_tool_browser_jina']) {
        const { default: tool } = await import('../../../pathways/system/entity/tools/' + name + '.js');
        const response = JSON.parse(await tool.executePathway({ args, resolver: {} }));
        t.is(response.value[0].content, fixture);
        t.regex(response.value[0].documentNotice, /scan has not been verified/);
        t.regex(tool.toolDefinition.function.description, /opening the actual asset/);
    }
});

test('one typed capacity failure falls back without diverting the next page', async t => {
    for (const [code, status] of [['BROWSER_BUSY', 503], ['BROWSER_TIMEOUT', 504]]) {
        const events = [], calls = [];
        const read = createBrowserService({ validateUrl: async () => {}, warn: e => events.push(e),
            info: e => events.push(e), fetchPage: async url => {
                calls.push(url);
                if (calls.length === 1) return { ok: false, status, json: async () => ({ code }) };
                if (url.startsWith('https://r.jina.ai/')) return { ok: true, text: async () => 'Fallback' };
                return page();
            } });
        const cfg = { ...options, resourceId: null, requestId: 'test-request' };
        t.is((await read(args, cfg)).source, 'jina');
        t.is((await read(args, cfg)).text, 'Article');
        t.like(events[0], { code, requestId: 'test-request' });
        t.like(events[1], { reason: code, outcome: 'success', requestId: 'test-request' });
    }
});

test('concurrent busy scrapes back off briefly, then admit the next helper request', async t => {
    let at = 0, helper = 0, delayed = [];
    const read = createBrowserService({ now: () => at, validateUrl: async () => {}, fetchPage: async url => {
        if (url.startsWith('https://r.jina.ai/')) return { ok: true, text: async () => 'Fallback' };
        if (++helper > 2) return page();
        await new Promise(resolve => delayed.push(resolve));
        return { ok: false, status: 503, json: async () => ({ code: 'BROWSER_BUSY' }) };
    } });
    const config = { ...options, resourceId: null };
    const requests = [read(args, config), read(args, config)];
    await new Promise(resolve => setImmediate(resolve));
    t.is(delayed.length, 2);
    delayed.forEach(resolve => resolve());
    await Promise.all(requests);
    t.is((await read(args, config)).source, 'jina');
    t.is(helper, 2);
    at = 1001;
    t.is((await read(args, config)).text, 'Article');
    t.is(helper, 3);
});
