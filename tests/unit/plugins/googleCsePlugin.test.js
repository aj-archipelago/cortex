import test from 'ava';
import sinon from 'sinon';
import { GoogleQuotaCircuit } from '../../../lib/googleSearchQuota.js';

const mockPathway = {
  name: 'google_cse',
  temperature: 0.0,
  prompt: '',
};

const mockModel = {
  name: 'google-cse',
  type: 'GOOGLE-CSE',
  url: 'https://www.googleapis.com/customsearch/v1',
  headers: { 'Content-Type': 'application/json' },
  requestsPerSecond: 10,
  maxTokenLength: 200000,
};

test.beforeEach(async t => {
  t.context.sandbox = sinon.createSandbox();
  t.context.originalEnv = { ...process.env };
  process.env.OPENAI_API_KEY = 'test-openai-key';
  process.env.GOOGLE_CSE_KEY = 'test-google-key';
  process.env.GOOGLE_CSE_CX = 'test-google-cx';
  const module = await import('../../../server/plugins/googleCsePlugin.js');
  const GoogleCsePlugin = module.default;
  t.context.plugin = new GoogleCsePlugin(mockPathway, mockModel);
  t.context.plugin.admitSearch = async () => ({ provider: 'google_cse' });
  t.context.plugin.getQuotaCircuit = () => t.context.circuit;
  t.context.circuit = new GoogleQuotaCircuit({ key: 'test' });
});

test.afterEach.always(t => {
  t.context.sandbox.restore();
  process.env = t.context.originalEnv;
});

test('getRequestParameters builds query params correctly', t => {
  const { plugin } = t.context;
  const text = 'pokemon';
  const parameters = {
    q: 'pokemon cards',
    num: 5,
    start: 2,
    safe: 'active',
    dateRestrict: 'w1',
    siteSearch: 'example.com',
    siteSearchFilter: 'i',
    searchType: 'image',
    gl: 'us',
    hl: 'en',
    lr: 'lang_en',
    sort: 'date',
    exactTerms: 'pikachu',
    excludeTerms: 'fake',
    orTerms: 'deck,booster',
    fileType: 'pdf',
    cx: 'override-cx',
  };

  const result = plugin.getRequestParameters(text, parameters, {});

  t.deepEqual(result, {
    data: [],
    params: {
      key: 'test-google-key',
      cx: 'override-cx',
      q: 'pokemon cards',
      num: 5,
      start: 2,
      safe: 'active',
      dateRestrict: 'w1',
      siteSearch: 'example.com',
      siteSearchFilter: 'i',
      searchType: 'image',
      gl: 'us',
      hl: 'en',
      lr: 'lang_en',
      sort: 'date',
      exactTerms: 'pikachu',
      excludeTerms: 'fake',
      orTerms: 'deck,booster',
      fileType: 'pdf',
    }
  });
});

test('execute sets method GET and calls executeRequest', async t => {
  const { plugin } = t.context;
  const spy = t.context.sandbox.stub(plugin, 'executeRequest').resolves('{"items": []}');

  const cortexRequest = {
    data: null,
    params: null,
    method: null,
    url: mockModel.url,
  };

  const res = await plugin.execute('pokemon', { q: 'pokemon' }, {}, cortexRequest);

  t.is(res, '{"items": []}');
  t.true(spy.calledOnce);
  const calledWith = spy.firstCall.args[0];
  t.is(calledWith.method, 'GET');
  t.is(calledWith.url, 'https://www.googleapis.com/customsearch/v1');
  t.deepEqual(calledWith.params.q, 'pokemon');
});

test('parseResponse returns JSON string', t => {
  const { plugin } = t.context;
  const data = { items: [{ link: 'https://example.com' }] };
  const res = plugin.parseResponse(data);
  t.is(res, JSON.stringify(data));
});

test('getRequestParameters throws error when query is empty', t => {
  const { plugin } = t.context;
  
  // Test with empty string for both q and text
  t.throws(() => {
    plugin.getRequestParameters('', {}, {});
  }, { message: 'Google Custom Search requires a non-empty query parameter (q or text)' });
  
  // Test with empty q parameter and no text
  t.throws(() => {
    plugin.getRequestParameters(undefined, { q: '' }, {});
  }, { message: 'Google Custom Search requires a non-empty query parameter (q or text)' });
  
  // Test with whitespace-only query
  t.throws(() => {
    plugin.getRequestParameters('   ', {}, {});
  }, { message: 'Google Custom Search requires a non-empty query parameter (q or text)' });
  
  // Test with whitespace-only q parameter
  t.throws(() => {
    plugin.getRequestParameters(undefined, { q: '  \t\n  ' }, {});
  }, { message: 'Google Custom Search requires a non-empty query parameter (q or text)' });
});

test('getRequestParameters throws error when query is undefined', t => {
  const { plugin } = t.context;
  
  // Test with undefined for both q and text
  t.throws(() => {
    plugin.getRequestParameters(undefined, {}, {});
  }, { message: 'Google Custom Search requires a non-empty query parameter (q or text)' });
  
  // Test with undefined q and no text
  t.throws(() => {
    plugin.getRequestParameters(undefined, { q: undefined }, {});
  }, { message: 'Google Custom Search requires a non-empty query parameter (q or text)' });
});

test('execute falls back on quota once and skips Google until reset', async t => {
  const { plugin, sandbox } = t.context;
  const google = sandbox.stub(plugin, 'executeRequest').rejects(new Error('Queries per day quota exceeded'));
  const foundry = sandbox.stub(plugin, 'executeFoundryFallback').resolves('{"items":[{"link":"https://example.com"}]}');
  for (let i = 0; i < 2; i++) {
    const response = await plugin.execute('query', {}, {}, { requestId: `quota-${i}` });
    t.truthy(JSON.parse(response).items.length);
  }
  t.true(google.calledOnce);
  t.true(foundry.calledTwice);
});

test('recovery probes bypass shared search cache and have one HTTP attempt', async t => {
  const { plugin, sandbox } = t.context;
  plugin.getQuotaCircuit = () => ({ enter: async () => ({ google: true, probe: true }), succeed: async () => {} });
  sandbox.stub(plugin, 'executeRequest').resolves('{"items":[]}');
  const request = { searchCache: { provider: 'google_cse' } };
  await plugin.execute('query', {}, {}, request);
  t.true(request.quotaRecoveryProbe);
  t.is(request.searchCache, undefined);
  t.is(request.executionPolicy.maxAttempts, 1);
});

test('Foundry fallback preserves CSE items, language, constraints and source citations', async t => {
  const { plugin, sandbox } = t.context;
  const citation = { title: 'QNA', url: 'https://qna.org.qa/' };
  const foundry = sandbox.stub(plugin, 'callFoundry').resolves(JSON.stringify({
    value: JSON.stringify({ results: [
      { title: 'QNA', url: citation.url, content: 'News' },
      { title: 'Other', url: 'https://example.com/', content: 'Other news' },
      { title: 'Invalid', url: '', content: 'Generated text' },
    ] }), citations: [citation],
  }));
  const result = JSON.parse(await plugin.executeFoundryFallback('أخبار قطر',
    { num: 3, siteSearch: 'qna.org.qa', dateRestrict: 'd2', safe: 'active' }, {},
    { reason: 'daily_quota', retryAt: Date.parse('2026-10-28T07:00:00Z') }));
  t.deepEqual(result.items, [{ title: 'QNA', link: citation.url, snippet: 'News' }]);
  t.is(result._searchProvider, 'foundry');
  t.deepEqual(result.citations, [citation]);
  t.is(foundry.firstCall.args[0].set_lang, 'ar');
  t.is(foundry.firstCall.args[0].freshness, 'd2');
  t.deepEqual(JSON.parse(foundry.firstCall.args[0].searchConstraints), {
    safe: 'active', dateRestrict: 'd2', siteSearch: 'qna.org.qa',
  });
});

test('Foundry fallback does not pretend unsupported image and pagination requests are web searches', async t => {
  const { plugin, sandbox } = t.context;
  const foundry = sandbox.stub(plugin, 'callFoundry');
  for (const parameters of [{ searchType: 'image' }, { start: 11 }, { cx: 'custom-engine' }]) {
    await t.throwsAsync(plugin.executeFoundryFallback('query', parameters, {}, {}), { message: /first-page web search/ });
  }
  t.false(foundry.called);
});

test('Foundry fallback rejects generated prose without source URLs', async t => {
  const { plugin, sandbox } = t.context;
  sandbox.stub(plugin, 'callFoundry').resolves(JSON.stringify({ value: 'No links, just generated prose.' }));
  await t.throwsAsync(plugin.executeFoundryFallback('query', {}, {}, {}), { message: /no usable source URLs/ });
});


test('user tier routes directly to Foundry and carries its timed reset', async t => {
  const { plugin, sandbox } = t.context;
  plugin.admitSearch = async () => ({ provider: 'foundry', retryAt: 2000000000000 });
  const google = sandbox.stub(plugin, 'executeRequest');
  const foundry = sandbox.stub(plugin, 'executeFoundryFallback').resolves('foundry');
  t.is(await plugin.execute('query', {}, {}, {}), 'foundry');
  t.false(google.called);
  t.deepEqual(foundry.firstCall.args[3], { reason: 'user_allowance', retryAt: 2000000000000 });
});

test('hard admission rejection never dispatches either paid provider', async t => {
  const { plugin, sandbox } = t.context;
  plugin.admitSearch = async () => { throw Object.assign(new Error('limited'), { code: 'SEARCH_LIMITED' }); };
  const google = sandbox.stub(plugin, 'executeRequest');
  const foundry = sandbox.stub(plugin, 'executeFoundryFallback');
  await t.throwsAsync(plugin.execute('query', {}, {}, {}), { code: 'SEARCH_LIMITED' });
  t.false(google.called); t.false(foundry.called);
});

test('valid empty Foundry results remain an empty search instead of an outage', async t => {
  const { plugin, sandbox } = t.context;
  sandbox.stub(plugin, 'callFoundry').resolves(JSON.stringify({ value: '{"results":[]}' }));
  const result = JSON.parse(await plugin.executeFoundryFallback('query', {}, {}, { reason: 'daily_quota', retryAt: 2000000000000 }));
  t.deepEqual(result.items, []);
});

test('Foundry fallback handles null, empty, and non-object responses without TypeError', async t => {
  const { plugin, sandbox } = t.context;
  const stub = sandbox.stub(plugin, 'callFoundry');
  for (const response of [null, undefined, '', 'null', '123']) {
    stub.resolves(response);
    await t.throwsAsync(
      plugin.executeFoundryFallback('query', {}, {}, { reason: 'daily_quota', retryAt: 2000000000000 }),
      { message: /Foundry search did not return results/ },
    );
  }
});
