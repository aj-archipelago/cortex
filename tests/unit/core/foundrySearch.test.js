import test from 'ava';
import { buildFoundrySearch, parseFoundrySearch } from '../../../lib/foundrySearch.js';
import { searchCacheKey } from '../../../lib/searchCache.js';

test('search prompt uses current date, language, time window and domain filter with one retrieval', t => {
    const { data: body } = buildFoundrySearch({ text: 'أخبار قطر', count: 3, set_lang: 'ar', market: 'ar-qa', freshness: 'd1',
        searchConstraints: JSON.stringify({ siteSearch: 'https://qna.org.qa/news', siteSearchFilter: 'i' }) },
    'candidate', new Date('2026-10-27T12:00:00Z'));
    t.is(body.model, 'candidate');
    t.is(body.max_tool_calls, 1);
    t.deepEqual(body.tools[0].filters.allowed_domains, ['qna.org.qa']);
    t.is(body.tools[0].user_location.country, 'QA');
    t.true(body.input.includes('2026-10-26'));
    t.true(body.input.includes('Language: ar'));
    t.false(body.store);
});

test('cache identity survives clock boundaries while current time and freshness advance in the prompt', t => {
    const parameters = { text: '"current news"', freshness: 'd1', count: 3, set_lang: 'ar', market: 'ar-qa',
        searchConstraints: JSON.stringify({ siteSearch: 'example.org', exactTerms: 'Current UTC time: 2026-10-28' }) };
    const first = buildFoundrySearch(parameters, 'candidate', new Date('2026-10-28T07:04:58Z'));
    const next = buildFoundrySearch(parameters, 'candidate', new Date('2026-10-28T07:05:04Z'));
    const key = built => searchCacheKey({ provider: 'foundry', url: 'https://example.org/search', params: built.keyParams });
    t.is(key(first), key(next));
    t.not(first.data.input, next.data.input);
    t.true(next.data.input.includes('Current UTC time: 2026-10-28T07:05:04.000Z'));
    t.true(next.data.input.includes('published since 2026-10-27T07:05:04.000Z'));
    for (const change of [{ text: 'current news' }, { count: 4 }, { set_lang: 'en' }, { market: 'ar-us' },
        { freshness: 'w1' }, { searchConstraints: '{"siteSearch":"different.org"}' }]) {
        t.not(key(first), key(buildFoundrySearch({ ...parameters, ...change }, 'candidate')));
    }
    t.not(key(first), key(buildFoundrySearch(parameters, 'different-model')));
});

test('source extraction rejects fabricated links and retains exact query strings', t => {
    const url = 'https://example.org/story?id=1&lang=ar';
    const response = { status: 'completed', output: [
        { type: 'web_search_call', status: 'completed', action: { sources: [{ url }] } },
        { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ results: [
            { title: 'Source', url, content: 'Snippet' }, { title: 'Duplicate', url, content: 'same' },
            { title: 'Invented', url: 'https://example.org/story', content: 'bad' },
        ] }) }] },
    ] };
    const parsed = parseFoundrySearch(response);
    t.deepEqual(JSON.parse(parsed.value).results.map(item => item.url), [url]);
    t.is(parsed.citations[0].url, url);
    t.throws(() => parseFoundrySearch({ ...response, status: 'incomplete' }), { message: 'Foundry search did not complete' });
    t.throws(() => parseFoundrySearch({ ...response, output: response.output.slice(1) }), { message: 'Foundry returned no completed search' });
});
