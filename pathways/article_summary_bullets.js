// pathways/article_summary_bullets.js
//
// Language-agnostic article summariser. The WordPress caller supplies the prompt
// (userPrompt) and model; this pathway is a thin A2-style wrapper. One LLM call,
// JSON bullets out. Uses the executePathway hook (like extract_weighted_keywords.js)
// so errors land on the request-scoped resolver and reach the GraphQL errors field.

import { Prompt } from '../server/prompt.js';

// WordPress can replace the editorial prompt, but the response contract belongs
// to this pathway and must remain present with either prompt.
// {{count}} is Handlebars-rendered from the request args.
const DEFAULT_SYSTEM_PROMPT =
`You are an editorial assistant. Summarise the article the user provides into exactly {{count}} bullet points, written in the same language as the article. Respond ONLY with a JSON object of the form {"bullets":["…","…","…"]}. Each bullet must be a single self-contained fact of at most 140 characters, must not introduce facts that are not in the article, and must preserve names accurately.`;

const RESPONSE_CONTRACT =
`Response format: return only a JSON object with the single key "bullets", whose value is a non-empty array of non-empty strings. Put each summary point in one string. This format is required even if the editorial instructions request a list or another presentation format. Follow the editorial instructions above for the content and language of each bullet.`;

const RESPONSE_FORMAT = {
    type: 'json_schema',
    json_schema: {
        name: 'article_summary_bullets',
        strict: true,
        schema: {
            type: 'object',
            properties: { bullets: { type: 'array', items: { type: 'string' } } },
            required: ['bullets'],
            additionalProperties: false,
        },
    },
};

export default {
    // Deterministic output for a structured summary.
    temperature: 0,

    // Parse + repair the model's JSON. NOTE: with json:true the `result` field is
    // returned as a JSON *string* — the caller must JSON.parse() it.
    json: true,

    // IMPORTANT: do NOT add a top-level `model:` field. Declaring `model` ONLY in
    // inputParameters lets a caller-supplied `model` arg take precedence at request
    // time (a top-level pathway.model would win and block the override).
    inputParameters: {
        text: '',            // article: headline + body (the user message)
        userPrompt: '',      // admin-edited system prompt from WordPress (overrides default)
        model: 'oai-gpt4o',  // GraphQL alias, NOT the /v1/models clean id. Overridable.
        count: 3,            // suggested bullet count (hint to the model, not strictly enforced)
    },

    // Build a two-message prompt (system = caller prompt or default, user = text),
    // run it, then validate the output shape. Failures return result: null with the
    // reason in the GraphQL errors field — never an error string in result, which
    // the caller JSON-parses.
    executePathway: async ({ args, runAllPrompts, resolver }) => {
        // The caller's prompt is Handlebars-compiled, so {{count}} is supported and
        // expected. A {{text}} placeholder is rejected: the article is always appended
        // as its own user message, and {{text}} in the prompt would inject it a second
        // time (doubled tokens, no error). Fail loud instead.
        if (/\{\{\{?\s*text\s*\}?\}\}/.test(args.userPrompt || '')) {
            resolver.logError('userPrompt must not contain a {{text}} placeholder — the article is appended automatically as the user message.');
            return null;
        }

        if (typeof args.text !== 'string' || args.text.trim() === '') {
            resolver.logError('Article text is required to generate summary bullets.');
            return null;
        }

        const systemContent = (args.userPrompt && args.userPrompt.trim() !== '')
            ? args.userPrompt
            : DEFAULT_SYSTEM_PROMPT;

        // Verified against the default Azure GPT-4o deployment. Apply this to the
        // request-scoped plugin, so other caller-selected models do not receive
        // schema options that their provider or API dialect may not support.
        if (resolver.modelName === 'oai-gpt4o' && resolver.model?.type === 'OPENAI-VISION') {
            resolver.modelExecutor.plugin.promptParameters.responseFormat = RESPONSE_FORMAT;
        }

        resolver.pathwayPrompt = [
            new Prompt({ messages: [
                { role: 'system', content: `${systemContent}\n\n${RESPONSE_CONTRACT}` },
                { role: 'user',   content: '{{{text}}}' },
            ]}),
        ];

        const parseAndValidate = (raw) => {
            if (raw == null) return { error: 'null', parsed: null };
            let parsed;
            try {
                parsed = JSON.parse(raw);
            } catch {
                return { error: 'parse', parsed: null };
            }
            const bullets = parsed?.bullets;
            const valid = Array.isArray(bullets)
                && bullets.length > 0
                && bullets.every((b) => typeof b === 'string' && b.trim() !== '');
            return { error: valid ? null : 'shape', parsed, bullets };
        };

        let result = await runAllPrompts({ ...args });
        let check = parseAndValidate(result);

        // Retry once when the model returns an empty bullets array despite non-empty article text.
        if (check.error === 'shape' && Array.isArray(check.bullets) && check.bullets.length === 0) {
            result = await runAllPrompts({ ...args });
            check = parseAndValidate(result);
        }

        if (check.error === 'null') {
            resolver.logError('Model returned no parseable JSON after retries.');
            return null;
        }

        if (check.error === 'parse') {
            resolver.logError('Model output was not parseable JSON.');
            return null;
        }

        if (check.error === 'shape') {
            const { parsed, bullets } = check;
            // Record structure and correlation only; article and generated text
            // must not be copied into logs or the GraphQL errors field.
            const valueType = (value) => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
            const diagnostic = {
                requestId: resolver.requestId,
                model: resolver.modelName,
                resultType: valueType(parsed),
                bulletsType: valueType(bullets),
                bulletCount: Array.isArray(bullets) ? bullets.length : null,
                invalidBulletCount: Array.isArray(bullets)
                    ? bullets.filter((b) => typeof b !== 'string' || !b.trim()).length
                    : null,
            };
            resolver.logError(`Model output did not match the expected {"bullets":[non-empty strings]} shape. ${JSON.stringify(diagnostic)}`);
            return null;
        }

        return result;
    },
};
