import { assistantMemory, editorFields, editorScope } from '../../../../lib/assistantMemory.js';

const isValidISOTimestamp = (timestamp) => {
    if (!timestamp) return false;
    const date = new Date(timestamp);
    // Check if valid date and specifically in ISO format
    return !isNaN(date) && timestamp === date.toISOString();
};

const isValidPriority = (priority) => {
    // Must be a whole number
    const num = parseInt(priority);
    return !isNaN(num) && num.toString() === priority && num > 0;
};

export const processMemoryContent = (content, { priority = 0, recentHours = 0, numResults = 0, stripMetadata = false }) => {
    if (!content) return content;
    if (typeof content !== 'string') content = String(content ?? '');
    if (!priority && !recentHours && !numResults && !stripMetadata) return content;

    const lines = content.split('\n');
    const currentTime = Date.now();
    const cutoffTime = recentHours > 0 ? currentTime - (recentHours * 60 * 60 * 1000) : 0;
    
    // Create array of lines with their timestamps for sorting
    const processedLinesWithDates = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const parts = line.split('|');
        
        // Skip invalid lines
        if (!parts[0]) continue;
        
        // Priority check with strict validation
        if (priority > 0) {
            if (!isValidPriority(parts[0])) continue;
            const memoryPriority = parseInt(parts[0]);
            if (memoryPriority > priority) continue;
        }
        
        // Recency check with strict ISO validation
        if (recentHours > 0) {
            if (!isValidISOTimestamp(parts[1])) continue;
            const entryTime = new Date(parts[1]).getTime();
            if (entryTime < cutoffTime) continue;
        }
        
        // Store the line with its timestamp for sorting
        const timestamp = isValidISOTimestamp(parts[1]) ? new Date(parts[1]).getTime() : 0;
        
        // If stripMetadata is true, only keep the content part
        const processedLine = stripMetadata && parts.length >= 3 
            ? parts.slice(2).join('|')  // Strip metadata if requested and format is valid
            : line;                     // Keep original line otherwise
            
        processedLinesWithDates.push({ line: processedLine, timestamp });
    }
    
    // Sort by timestamp descending (newest first)
    processedLinesWithDates.sort((a, b) => b.timestamp - a.timestamp);
    
    // Take the top N results if specified
    const finalLines = numResults > 0
        ? processedLinesWithDates.slice(0, numResults)
        : processedLinesWithDates;
    
    // Extract just the lines and join them
    return finalLines.map(entry => entry.line).join('\n');
};

export default {
    inputParameters: {
        contextId: ``,
        section: `memoryAll`,
        priority: 0,
        recentHours: 0,
        numResults: 0,
        stripMetadata: false,
        entityId: ``,
        includeRevision: false,
        contextKey: ``
    },
    model: 'oai-gpt4o',

    requestLoggingDisabled: true,
    resolver: async (_parent, args, _contextValue, _info) => {
        const scope = await editorScope(args);
        const state = await assistantMemory().snapshot(scope, args.contextKey);
        const section = args.section || 'memoryAll';
        if (section !== 'memoryAll') {
            return Object.hasOwn(state.archive, section) ? processMemoryContent(state.archive[section], args) : '';
        }
        const result = Object.fromEntries(editorFields.map(name => [name, processMemoryContent(state.archive[name], args)]));
        if (args.includeRevision) result.memoryRevision = state.revision;
        return JSON.stringify(result, null, 2);
    },
};
