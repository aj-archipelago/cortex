import { normalizeUsage } from '../../lib/normalizeUsage.js';
import { StringDecoder } from 'node:string_decoder';
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib';

export { normalizeUsage as geminiUsage };

export const RESPONSE_TERMINALS = new Set([
    'response.completed', 'response.incomplete', 'response.done', 'response.failed', 'response.cancelled',
]);

const MAX_OBSERVATION_BYTES = 2 * 1024 * 1024;
const WORK_PER_TURN = 64 * 1024;

// This observer never supplies bytes to the relay. It has a bounded queue and
// does its parsing on later event-loop turns; falling behind disables observation
// rather than slowing or changing the provider response.
export function createNativeUsageObserver({ protocol, streaming, encoding, onUsage, onEvent, candidateCount = 1,
    maxBytes = MAX_OBSERVATION_BYTES }) {
    let resolveDone;
    const done = new Promise(resolve => { resolveDone = resolve; });
    const state = { last_event: null, terminal_event: null, terminal_seen: false, response_id: null, observation_error: null };
    const decoder = new StringDecoder('utf8');
    let queue = [], queuedBytes = 0, scheduled = false, ended = false, settled = false, ending = false;
    let line = '', data = '', eventName = '', skipLF = false, skippingEvent = false;
    let document = '', usage = null, model = null, usageReported = false;
    let decompressor;
    const candidates = new Map();
    const expectedCandidates = Number.isInteger(candidateCount) && candidateCount > 0 && candidateCount <= 8 ? candidateCount : 1;

    const finish = () => {
        if (settled) return;
        settled = true;
        queue = []; queuedBytes = 0;
        line = ''; data = ''; document = '';
        resolveDone(state);
    };
    const disable = reason => {
        if (settled) return;
        state.observation_error = reason;
        decompressor?.destroy();
        finish();
    };
    const report = (reportedUsage, reportedModel) => {
        if (usageReported || !reportedUsage) return;
        // logTokenUsage does its own validation and once-only accounting.
        usageReported = onUsage(reportedUsage, reportedModel) !== false;
    };
    const observeGemini = parsed => {
        if (!parsed) return;
        if (parsed.usageMetadata) usage = normalizeUsage(parsed.usageMetadata);
        if (parsed.modelVersion) model = parsed.modelVersion;
        if (typeof parsed.responseId === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(parsed.responseId)) state.response_id = parsed.responseId;
        for (const candidate of parsed.candidates || []) {
            const index = candidate.index ?? 0;
            if (!Number.isInteger(index) || index < 0 || index >= expectedCandidates) continue;
            candidates.set(index, candidates.get(index) || Boolean(candidate.finishReason && candidate.finishReason !== 'FINISH_REASON_UNSPECIFIED'));
        }
        if (parsed.error) state.terminal_event = 'error';
        else if (parsed.promptFeedback?.blockReason) state.terminal_event = 'gemini.blocked';
        else if (candidates.size >= expectedCandidates && [...candidates.values()].every(Boolean)) state.terminal_event = 'gemini.finish';
        state.terminal_seen = Boolean(state.terminal_event);
        state.last_event = state.terminal_event || 'gemini.content';
        onEvent?.(state.last_event);
    };
    const parseEvent = () => {
        if (!data || skippingEvent) return;
        if (protocol === 'chat' && data.trim() === '[DONE]') {
            state.last_event = '[DONE]'; state.terminal_event = '[DONE]'; state.terminal_seen = true;
            onEvent?.(state.last_event);
            return;
        }
        let parsed;
        // Named content deltas do not carry accounting data. Avoid parsing model
        // output just to discard it; unknown fields still pass through the relay.
        if (!eventName || RESPONSE_TERMINALS.has(eventName) ||
            ['response.created', 'message_start', 'message_delta', 'message_stop', 'error'].includes(eventName)) {
            try { parsed = JSON.parse(data); } catch { /* non-JSON SSE is valid */ }
        }
        if (protocol === 'gemini') {
            observeGemini(parsed);
            return;
        }
        const type = parsed?.type || eventName;
        // Event names and IDs only; never retain response text in diagnostics.
        if (typeof type === 'string' && /^[a-zA-Z0-9_.-]{1,100}$/.test(type)) state.last_event = type;
        const id = parsed?.response?.id || parsed?.message?.id;
        if (typeof id === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(id)) state.response_id = id;
        onEvent?.(state.last_event);
        if (protocol === 'chat') report(parsed?.usage, parsed?.model);
        if (protocol === 'messages') {
            if (type === 'message_start') {
                usage = parsed?.message?.usage ? { ...parsed.message.usage } : usage;
                model = parsed?.message?.model || model;
            } else if (type === 'message_delta' && parsed?.usage) {
                usage = { ...usage, ...parsed.usage };
            }
        }
        if (type === 'error') { state.terminal_seen = true; state.terminal_event = type; }
        if (RESPONSE_TERMINALS.has(type) || type === 'message_stop') {
            state.terminal_seen = true;
            state.terminal_event = type;
            report(usage || parsed?.response?.usage || parsed?.message?.usage || parsed?.usage,
                parsed?.response?.model || parsed?.message?.model || parsed?.model || model);
        }
    };
    const consumeLine = () => {
        if (!line) {
            parseEvent();
            data = ''; eventName = ''; skippingEvent = false;
        } else if (!skippingEvent) {
            const colon = line.indexOf(':');
            const field = colon < 0 ? line : line.slice(0, colon);
            let value = colon < 0 ? '' : line.slice(colon + 1);
            if (value.startsWith(' ')) value = value.slice(1);
            if (field === 'data') data += value + '\n';
            if (field === 'event') eventName = value;
        }
        line = '';
    };
    const consume = text => {
        if (!streaming) {
            if (document.length + text.length > maxBytes) return disable('document_too_large');
            document += text;
            return;
        }
        // Normalize line endings for observation only. CRLF may span chunks.
        // Append slices rather than building long strings one character at a time.
        const append = part => {
            if (!part) return;
            if (skippingEvent) { line = 'x'; return; }
            if (line.length + data.length + part.length > maxBytes) {
                state.observation_error = 'event_too_large';
                skippingEvent = true; line = 'x'; data = '';
            } else line += part;
        };
        let position = 0;
        if (skipLF && text.length) { skipLF = false; if (text[0] === '\n') position = 1; }
        const endings = /\r\n|\r|\n/g;
        endings.lastIndex = position;
        let match;
        while ((match = endings.exec(text))) {
            append(text.slice(position, match.index));
            consumeLine();
            position = endings.lastIndex;
            skipLF = match[0] === '\r' && position === text.length;
        }
        append(text.slice(position));
    };
    const drain = () => {
        scheduled = false;
        if (settled) return;
        try {
            let remaining = WORK_PER_TURN;
            while (queue.length && remaining > 0) {
                const chunk = queue[0];
                const take = Math.min(remaining, chunk.length);
                if (take === chunk.length) queue.shift(); else queue[0] = chunk.subarray(take);
                queuedBytes -= take; remaining -= take;
                consume(decoder.write(chunk.subarray(0, take)));
                if (settled) return;
            }
            if (queue.length) schedule();
            else if (ended) {
                consume(decoder.end());
                if (streaming && !settled) {
                    // Providers may end after a terminal data line without a
                    // newline or blank separator. Flush observation only; the
                    // relay must preserve the original bytes unchanged.
                    if (line) consumeLine();
                    parseEvent();
                }
                if (!streaming && !settled) {
                    let parsed;
                    try { parsed = JSON.parse(document); } catch { /* error/text bodies need no usage */ }
                    if (protocol === 'gemini') observeGemini(parsed);
                    else report(parsed?.usage, parsed?.model);
                }
                // Usage snapshots can precede the final finishReason or arrive
                // in a separate final event. Settle the last provider snapshot.
                if (protocol === 'gemini' && !settled) report(usage, model);
                finish();
            }
        } catch { disable('observer_failed'); }
    };
    const schedule = () => {
        if (!scheduled && !settled) { scheduled = true; setImmediate(drain); }
    };
    const enqueue = chunk => {
        if (settled) return;
        if (queuedBytes + chunk.length > maxBytes || queue.length >= 4096) return disable('observer_backlog');
        queue.push(chunk); queuedBytes += chunk.length; schedule();
    };
    const coding = String(encoding || 'identity').trim().toLowerCase();
    if (coding === 'gzip' || coding === 'x-gzip') decompressor = createGunzip();
    else if (coding === 'deflate') decompressor = createInflate();
    else if (coding === 'br') decompressor = createBrotliDecompress();
    else if (coding !== 'identity') disable('unsupported_content_encoding');
    if (decompressor) {
        decompressor.on('data', enqueue);
        decompressor.on('error', () => disable('observation_decode_failed'));
        decompressor.on('end', () => { ended = true; schedule(); });
    }
    return {
        state, done,
        write(chunk) {
            if (settled) return;
            try {
                if (decompressor) {
                    if (decompressor.writableLength + chunk.length > maxBytes) return disable('observer_backlog');
                    decompressor.write(chunk);
                } else enqueue(chunk);
            } catch { disable('observer_failed'); }
        },
        end() {
            if (settled || ending) return;
            ending = true;
            try {
                if (decompressor) decompressor.end();
                else { ended = true; schedule(); }
            } catch { disable('observer_failed'); }
        },
    };
}
