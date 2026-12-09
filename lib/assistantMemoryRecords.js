import { createHash } from 'node:crypto';

export const sections = ['memorySelf', 'memoryDirectives', 'memoryTopics', 'memoryUser'];
export const searchableSections = [...sections, 'memoryLegacy'];

// GraphQL MultiMessage represents each content part as a JSON string.
// Internal API callers may supply the same part as an object, or bare text.
export function memoryQuery(history) {
    const content = history?.findLast((message) => message.role === 'user')?.content;
    let text = '';
    for (let part of Array.isArray(content) ? content : [content]) {
        if (typeof part === 'string' && part.trimStart().startsWith('{')) {
            if (part.length > 8192) continue; // Avoid decoding serialized images and files on the chat path.
            try {
                part = JSON.parse(part);
            } catch {
                /* bare text */
            }
        }
        const value = typeof part === 'string' ? part : part?.type === 'text' ? part.text : '';
        if (typeof value === 'string' && value) text += (text ? ' ' : '') + value.slice(0, 2000);
        if (text.length >= 2000) break;
    }
    return text.slice(0, 2000);
}

function words(text) {
    return (
        text
            .normalize('NFKD')
            .toLowerCase()
            .replace(/\p{M}|ـ/gu, '')
            .replace(/[أإآٱ]/g, 'ا')
            .replace(/ى/g, 'ي')
            .match(/[\p{L}\p{N}]+/gu)
            ?.map((word) => (word.length > 4 && word.startsWith('ال') ? word.slice(2) : word)) || []
    );
}

const stop = new Set(
    words(
        'what where when why did do we my me of and in the is a on about please remember recall ماذا ما هو هي من عن على في هل كان تذكر'
    )
);

export function memoryRows(archive, selected = searchableSections) {
    const rows = [];
    for (const section of selected) {
        const counts = new Map();
        for (const [line, raw] of (archive[section] || '').split('\n').entries()) {
            if (!raw.trim()) continue;
            // The historical root is free text. A pipe-delimited line in it
            // has no section metadata and must remain searchable in full.
            const match = section === 'memoryLegacy' ? null : /^(\d+)\|([^|]*)\|([\s\S]*)$/.exec(raw);
            const ordinal = counts.get(raw) || 0;
            counts.set(raw, ordinal + 1);
            const id = createHash('sha256')
                .update(JSON.stringify([section, raw, ordinal]))
                .digest('hex');
            rows.push({
                id,
                section,
                line,
                content: match ? match[3] : raw,
                priority: match ? Number(match[1]) : 3,
                date: match?.[2] || '',
                raw,
            });
        }
    }
    return rows;
}

export function promptSections(archive) {
    // A prompt limit never trims the canonical archive. Each populated category
    // gets its own space so a large self description cannot displace directives.
    const output = sections.map((section) => {
        const topics = section === 'memoryTopics';
        const entries = [];
        const limit = section === 'memoryDirectives' ? Infinity : 1200;
        for (const line of (archive[section] || '').split('\n')) {
            if (!line || (!topics && !line.startsWith('1|'))) continue;
            const first = line.indexOf('|');
            const second = line.indexOf('|', first + 1);
            entries.push({
                text: topics || second < 0 ? line : line.slice(second + 1),
                time: second >= 0 ? Date.parse(line.slice(first + 1, second)) || 0 : 0,
            });
        }
        entries.sort((a, b) => b.time - a.time);
        let text = '';
        for (const entry of topics ? entries.slice(0, 10) : entries) {
            text += (text ? '\n' : '') + entry.text;
            if (text.length >= limit) break;
        }
        return text.slice(0, limit);
    });
    // Only the historical single-block memory is canonical. Old memoryContext
    // search summaries cross chat boundaries and are deliberately not preloaded.
    output.push((archive.memoryLegacy || '').slice(0, 800));
    return output;
}

export function searchNotes(archive, query, section = 'memoryAll', order = 'relevance', offset = 0) {
    const selected =
        section === 'memoryAll'
            ? searchableSections
            : [section].filter((s) => searchableSections.includes(s));
    const terms = [...new Set(words(query).filter((word) => !stop.has(word)))];
    const rows = memoryRows(archive, selected);
    const frequency = new Map();
    const candidates = [];
    for (const row of rows) {
        const tokens = new Set(words(row.content + ' ' + row.date));
        const hits = terms.filter((term) => tokens.has(term));
        if (!hits.length && (terms.length || order === 'relevance')) continue;
        for (const term of hits) frequency.set(term, (frequency.get(term) || 0) + 1);
        candidates.push({ row, hits });
    }
    for (const candidate of candidates) {
        candidate.score = candidate.hits.reduce(
            (sum, term) => sum + Math.log1p(rows.length / frequency.get(term)),
            0
        );
    }
    const time = (row) => Date.parse(row.date) || 0;
    candidates.sort((a, b) => {
        const chronological = time(b.row) - time(a.row);
        if (order === 'oldest') return -chronological || b.score - a.score;
        if (order === 'latest') return chronological || b.score - a.score;
        return b.score - a.score || a.row.priority - b.row.priority || chronological;
    });
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid memory offset.');
    return candidates.slice(offset, offset + 8).map(({ row }) => ({
        id: row.id,
        section: row.section,
        date: row.date,
        content: row.content.slice(0, 1600),
        ...(row.content.length > 1600 && { truncated: true }),
    }));
}

export function editNotes(archive, items, timestamp) {
    if (!Array.isArray(items) || !items.length) throw new Error('Supply memory items.');
    const rows = memoryRows(archive);
    const targets = new Map(rows.map((row) => [row.id, row]));
    const edits = new Map();
    const appends = new Map();
    const seen = new Set(rows.map((row) => JSON.stringify([row.section, row.priority, row.content])));
    for (const item of items) {
        const action = item.action || 'add';
        const target = targets.get(item.id);
        if (!['add', 'replace', 'forget'].includes(action)) throw new Error('Invalid memory action.');
        if (action !== 'add' && (!target || edits.has(item.id)))
            throw new Error('Memory changed. Search again before editing.');
        if (action === 'forget') {
            edits.set(item.id, null);
            continue;
        }
        const section = item.section || target?.section || 'memoryUser';
        const priority = Number(
            item.priority || target?.priority || (section === 'memoryDirectives' ? 1 : 3)
        );
        if (
            !searchableSections.includes(section) ||
            (action === 'add' && section === 'memoryLegacy') ||
            !Number.isInteger(priority) ||
            priority < 1 ||
            typeof item.content !== 'string' ||
            !item.content.trim()
        ) {
            throw new Error('Invalid memory item.');
        }
        const replacement = [];
        for (const content of item.content.split('\n')) {
            const identity = JSON.stringify([section, priority, content]);
            if (action === 'add' && seen.has(identity)) continue;
            replacement.push(section === 'memoryLegacy' ? content : [priority, timestamp, content].join('|'));
            seen.add(identity);
        }
        if (action === 'replace')
            edits.set(item.id, section === target.section ? replacement.join('\n') : null);
        if (action === 'add' || section !== target?.section) {
            appends.set(section, [...(appends.get(section) || []), ...replacement]);
        }
    }
    const result = { ...archive };
    for (const section of searchableSections) {
        const changes = rows.filter((row) => row.section === section && edits.has(row.id));
        if (changes.length) {
            const lines = result[section].split('\n');
            for (const row of changes) lines[row.line] = edits.get(row.id);
            result[section] = lines.filter((line) => line !== null).join('\n');
        }
        if (appends.get(section)?.length) {
            result[section] = [result[section], ...appends.get(section)]
                .filter((line, i) => i || line)
                .join('\n');
        }
    }
    return result;
}

// Low-priority notes commonly belong to work the user is about to continue.
// Keep a bounded selection in the encrypted view for spontaneous recall.
export function recentFacts(archive) {
    const entries = [];
    const byTime = (a, b) => b.time - a.time;
    let cutoff = -Infinity;
    let previousStamp, time;
    for (const raw of archive.memoryUser.split('\n')) {
        if (!raw || raw.startsWith('1|')) continue;
        const header = /^\d+\|([^|]*)\|/.exec(raw);
        const stamp = header?.[1] || '';
        if (stamp !== previousStamp) {
            previousStamp = stamp;
            time = Date.parse(stamp) || 0;
        }
        if (time <= cutoff) continue;
        const start = header?.[0].length || 0;
        entries.push({ text: raw.slice(start, start + 360), time });
        if (entries.length === 64) {
            entries.sort(byTime).length = 32;
            cutoff = entries[31].time;
        }
    }
    return entries
        .sort(byTime)
        .slice(0, 32)
        .map((row) => row.text);
}

export function contextualView(prepared, query) {
    const { recent = [], ...view } = prepared;
    if (!query || !recent.length) return view;
    const terms = new Set(words(query).filter((term) => !stop.has(term)));
    const matches = recent
        .map((text) => {
            const tokens = new Set(words(text));
            return { text, hits: [...terms].filter((term) => tokens.has(term)).length };
        })
        .filter((row) => row.hits)
        .sort((a, b) => b.hits - a.hits)
        .slice(0, 3);
    // A translated question can have zero shared tokens with the original.
    // Include two recent facts so the answering model can recognize either language.
    const selected = [...new Set([...matches.map((row) => row.text), ...recent.slice(0, 2)])];
    if (selected.length) {
        view.sections = [...view.sections];
        view.sections[4] = [view.sections[4], ...selected].filter(Boolean).join('\n');
    }
    return view;
}
