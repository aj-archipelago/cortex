// sys_tool_analyzefile.js
// Entity tool that analyzes one or more files and answers questions about them

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Prompt } from '../../../../server/prompt.js';
import { generateFileMessageContent } from '../../../../lib/fileUtils.js';
import { axios } from '../../../../lib/requestExecutor.js';
import { cfhAxios } from '../../../../lib/cfhClient.js';
import { config } from '../../../../config.js';
import logger from '../../../../lib/logger.js';

const MAX_INLINE_PDF_BYTES = 15 * 1024 * 1024;
const MAX_CONVERTED_TEXT_CHARS = 400_000;

const CONVERTIBLE_OFFICE_EXTENSIONS = new Set([
    '.doc', '.docx', '.docm', '.dot', '.dotx', '.dotm',
    '.xls', '.xlsx', '.xlsm', '.xlt', '.xltx', '.xltm',
    '.ppt', '.pptx', '.pptm', '.pot', '.potx', '.potm', '.pps', '.ppsx', '.ppsm',
    '.odt', '.ott', '.ods', '.ots', '.odp', '.otp', '.rtf',
]);

const CONVERTIBLE_OFFICE_MIME_PREFIXES = [
    'application/msword',
    'application/vnd.ms-excel',
    'application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.',
    'application/vnd.ms-word.',
    'application/vnd.ms-excel.',
    'application/vnd.ms-powerpoint.',
    'application/vnd.oasis.opendocument.',
    'application/rtf',
    'text/rtf',
];

const UNSUPPORTED_BINARY_EXTENSIONS = new Set([
    '.zip', '.tar', '.gz', '.tgz', '.7z', '.rar', '.bz2', '.xz',
    '.exe', '.dmg', '.pkg', '.iso', '.bin', '.dll', '.so', '.wasm',
]);

const UNSUPPORTED_BINARY_MIMES = new Set([
    'application/zip',
    'application/x-zip-compressed',
    'application/gzip',
    'application/x-gzip',
    'application/x-tar',
    'application/x-7z-compressed',
    'application/x-rar-compressed',
    'application/vnd.rar',
]);

function extractExtension(fileContent, fileParam) {
    for (const candidate of [fileContent?.url, fileContent?.gcs, fileContent?.blobPath, fileParam]) {
        if (!candidate || typeof candidate !== 'string') continue;
        const clean = candidate.split('?')[0].split('#')[0];
        const ext = path.posix.extname(clean).toLowerCase();
        if (ext) return ext;
    }
    return '';
}

function getNormalizedMimeType(fileContent) {
    return String(fileContent?.mimeType || '').split(';')[0].trim().toLowerCase();
}

function isConvertibleOfficeDocument(fileContent, fileParam) {
    const mimeType = getNormalizedMimeType(fileContent);
    if (CONVERTIBLE_OFFICE_MIME_PREFIXES.some(prefix =>
        prefix.endsWith('.') ? mimeType.startsWith(prefix) : mimeType === prefix
    )) {
        return true;
    }
    return CONVERTIBLE_OFFICE_EXTENSIONS.has(extractExtension(fileContent, fileParam));
}

function isUnsupportedArchiveOrBinary(fileContent, fileParam) {
    const mimeType = getNormalizedMimeType(fileContent);
    if (UNSUPPORTED_BINARY_MIMES.has(mimeType)) {
        return true;
    }
    return UNSUPPORTED_BINARY_EXTENSIONS.has(extractExtension(fileContent, fileParam));
}

async function convertOfficeDocumentForAnalysis(fileContent, fileParam) {
    const sourceUrl = fileContent?.url;
    const label = path.posix.basename(String(fileContent?.blobPath || fileParam || 'document').split('?')[0]);
    if (!sourceUrl || (!sourceUrl.startsWith('http://') && !sourceUrl.startsWith('https://'))) {
        throw new Error(`UNSUPPORTED_FILE_FORMAT: "${label}" cannot be converted without an accessible HTTP(S) URL.`);
    }

    // 1. Prefer LibreOffice PDF conversion when DOC_TO_PDF_SERVICE_URL is configured
    //    so slides, tables, charts, embedded images, and legacy .doc/.ppt render faithfully.
    const docToPdfBase = (process.env.DOC_TO_PDF_SERVICE_URL || '').trim();
    if (docToPdfBase) {
        try {
            const convertEndpoint = `${docToPdfBase.replace(/\/+$/, '')}/convert`;
            const response = await axios.post(
                convertEndpoint,
                { uri: sourceUrl },
                {
                    responseType: 'arraybuffer',
                    timeout: 60_000,
                    maxContentLength: MAX_INLINE_PDF_BYTES + 5 * 1024 * 1024,
                    validateStatus: (status) => status >= 200 && status < 500,
                },
            );
            if (response.status === 200 && response.data) {
                const pdfBuffer = Buffer.isBuffer(response.data)
                    ? response.data
                    : Buffer.from(response.data);
                if (
                    pdfBuffer.length > 4 &&
                    pdfBuffer.length <= MAX_INLINE_PDF_BYTES &&
                    pdfBuffer.subarray(0, 5).toString('ascii') === '%PDF-'
                ) {
                    return {
                        type: 'image_url',
                        url: `data:application/pdf;base64,${pdfBuffer.toString('base64')}`,
                        mimeType: 'application/pdf',
                        blobPath: fileContent.blobPath,
                    };
                }
                logger.warn(`DOC_TO_PDF conversion skipped for ${label}: unexpected PDF response (${pdfBuffer.length} bytes)`);
            } else {
                logger.warn(`DOC_TO_PDF conversion returned HTTP ${response.status} for ${label}; trying text conversion fallback`);
            }
        } catch (err) {
            logger.warn(`DOC_TO_PDF conversion failed for ${label}: ${err.message}; trying text conversion fallback`);
        }
    }

    // 2. Fallback to cortex-file-handler document conversion (MarkItDown / XLSX -> text chunks)
    const fileHandlerUrl = config.get('whisperMediaApiUrl');
    if (fileHandlerUrl) {
        try {
            const cfhUrl = new URL(fileHandlerUrl);
            cfhUrl.searchParams.set('uri', sourceUrl);
            cfhUrl.searchParams.set('requestId', randomUUID());
            const response = await cfhAxios.get(cfhUrl.toString(), {
                timeout: 60_000,
                validateStatus: (status) => status >= 200 && status < 500,
            });
            if (response.status === 200 && response.data) {
                const chunks = Array.isArray(response.data)
                    ? response.data.filter(chunk => typeof chunk === 'string')
                    : (typeof response.data === 'string' ? [response.data] : []);
                const text = chunks.join('\n').trim();
                if (text) {
                    const bounded = text.length > MAX_CONVERTED_TEXT_CHARS
                        ? `${text.slice(0, MAX_CONVERTED_TEXT_CHARS)}\n\n[Truncated after ${MAX_CONVERTED_TEXT_CHARS} characters]`
                        : text;
                    return {
                        type: 'text',
                        text: `[Converted document content from ${label}]\n\n${bounded}`,
                    };
                }
            }
        } catch (err) {
            logger.warn(`CFH document conversion fallback failed for ${label}: ${err.message}`);
        }
    }

    throw new Error(`UNSUPPORTED_FILE_FORMAT: Could not convert Office document "${label}" (${getNormalizedMimeType(fileContent) || extractExtension(fileContent, fileParam)}) for visual analysis.`);
}

function recoveryMessage(message) {
    if (/UNSUPPORTED_FILE_FORMAT|mimeType parameter with value .* not supported/i.test(message)) {
        return "This file format cannot be analyzed directly. Supported formats are PDF, Office documents (Word/PowerPoint/Excel), text/markdown, images, audio, and video. Extract archives like ZIP files first or convert the file to PDF.";
    }
    if (/FILE_URL_EXPIRED/.test(message)) {
        return "The file link expired and could not be renewed. Select the file again from your collection or upload a fresh copy.";
    }
    if (/BLOCKED_URL|URL_BLOCKED|blocked URL|URL (?:is )?not allowed/i.test(message)) {
        return "The vision provider blocked this URL. Report that the file was not reviewed. Ask for an authorized upload instead of retrying the blocked URL.";
    }
    if (/REJECTED_SCHEDULE_TIME_OVER_DEADLINE/i.test(message)) {
        return "The vision provider timed out while downloading the media file URL. Avoid repeating the same full-file call. Ask for a smaller or split file.";
    }
    if (/URL_REJECTED|Cannot fetch content from the provided URL/i.test(message)) {
        return "The vision provider could not retrieve the file at this URL. The cause is unknown. Ask for a fresh accessible file or an upload.";
    }
    if (/INVALID_ARGUMENT|invalid argument/i.test(message)) {
        return "The vision provider rejected the request. Check the file format and request parameters before retrying.";
    }
    return "The file analysis failed. Please verify the file is accessible and in a supported format, or try a different file.";
}

export default {
    prompt:
        [
            new Prompt({ messages: [
                {"role": "system", "content": `You are the part of an AI entity named {{aiName}} that can view, hear, and understand files of all sorts (images, videos, audio, pdfs, text, etc.) - you provide the capability to view and analyze files that the user provides.\nBase every finding on the attached files. If a file cannot be accessed or decoded, report that limitation instead of reconstructing its contents from the instructions.\nFor audio/video, distinguish audible speech from visible subtitles. Silence is not speech: report that no speech is audible, and never invent words, speakers, events, or timestamps. Mark unclear speech as inaudible. State the time ranges actually reviewed and any gaps; do not claim a complete transcript or exhaustive subtitle review when coverage is partial.\n{{renderTemplate AI_DATETIME}}`},
                "{{chatHistory}}",
            ]}),
        ],
    inputParameters: {
        chatHistory: [{role: '', content: []}],
        files: { type: 'array', items: { type: 'string' }, default: [] },
        fileAccessPlan: { type: 'array', items: { objType: 'FileAccessTargetInput' }, default: [] },
        detailedInstructions: '',
        startSeconds: { type: 'number' },
        endSeconds: { type: 'number' },
        contextId: ``,
        contextKey: ``,
        aiName: "Jarvis",
        language: "English",
    },
    max_tokens: 8192,
    model: 'gemini-flash-38-vision',
    useInputChunking: false,
    timeout: 600,
    geminiSafetySettings: [{category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_ONLY_HIGH'},
        {category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_ONLY_HIGH'},
        {category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH'},
        {category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_ONLY_HIGH'}],
    toolDefinition: [{
        type: "function",
        icon: "📄",
        function: {
            name: "AnalyzePDF",
            description: "Use specifically for reading, analyzing, and answering questions about PDF file content. Do not use this tool for analyzing and answering questions about other file types.",
            parameters: {
                type: "object",
                properties: {
                    detailedInstructions: {
                        type: "string",
                        description: "Detailed instructions about what you need the tool to do - questions you need answered about the files, etc."
                    },
                    files: {
                        type: "array",
                        items: {
                            type: "string"
                        },
                        description: "Array of files to analyze. Prefer blobPath, workspacePath like /workspace/files/..., URL, or GCS URL from the file object. Legacy hashes and filenames are supported as fallbacks."
                    },
                    userMessage: {
                        type: "string",
                        description: "A user-friendly message that describes what you're doing with this tool"
                    }
                },
                required: ["detailedInstructions", "files", "userMessage"]
            }
        }
    },
    {
        type: "function",
        icon: "🎥",
        function: {
            name: "AnalyzeVideo",
            description: "Use specifically for reading, analyzing, and answering questions about video or audio file content. You MUST use this tool to look at video or audio files. Supports YouTube URLs (youtube.com, youtu.be), direct video/audio URLs, and files from the file collection. Best for short videos or specific excerpts; for full-episode transcription or exhaustive review of long recordings, ask the user to upload the file to chat and use ReviewFiles.",
            parameters: {
                type: "object",
                properties: {
                    detailedInstructions: {
                        type: "string",
                        description: "Detailed instructions about what you need the tool to do - questions you need answered about the files, etc."
                    },
                    files: {
                        type: "array",
                        items: {
                            type: "string"
                        },
                        description: "Array of files to analyze. Each can be: (1) A YouTube URL (youtube.com/watch?v=..., youtu.be/..., youtube.com/shorts/..., youtube.com/embed/...), (2) a direct video/audio file URL, (3) a file reference such as blobPath, workspacePath like /workspace/files/..., URL, GCS URL, legacy hash, or filename."
                    },
                    userMessage: {
                        type: "string",
                        description: "A user-friendly message that describes what you're doing with this tool"
                    }
                },
                required: ["detailedInstructions", "files", "userMessage"]
            }
        }
    }],

    executePathway: async ({args, runAllPrompts, resolver}) => {
        try {
            // Create a clean chat history with just the file and task - don't include previous chat history
            // This prevents confusion from function results and other context
            const cleanChatHistory = [];

            // Generate file message content if provided
            // Support both 'files' array and legacy 'file' parameter for backward compatibility
            const filesToProcess = args.files && Array.isArray(args.files) && args.files.length > 0
                ? args.files
                : (args.file ? [args.file] : []);

            if (filesToProcess.length > 0) {
                const fileAccessPlan = Array.isArray(args.fileAccessPlan)
                    ? args.fileAccessPlan
                    : null;

                if (!fileAccessPlan || fileAccessPlan.length === 0) {
                    const errorMessage = `Files not found: fileAccessPlan is required to look up files in the collection.`;
                    resolver.tool = JSON.stringify({ toolUsed: "vision" });
                    return JSON.stringify({
                        error: errorMessage,
                        recoveryMessage: "The files were not found. Please verify the files exist in the collection or provide valid file references."
                    });
                }

                // Process all files
                const fileContents = [];
                const errors = [];

                for (const fileParam of filesToProcess) {
                    const fileContent = await generateFileMessageContent(fileParam, fileAccessPlan);
                    if (!fileContent) {
                        errors.push(`File not found: "${fileParam}"`);
                        continue;
                    }
                    if (isUnsupportedArchiveOrBinary(fileContent, fileParam)) {
                        const label = path.posix.basename(String(fileContent.blobPath || fileParam || 'file').split('?')[0]);
                        const mime = getNormalizedMimeType(fileContent) || extractExtension(fileContent, fileParam) || 'unknown';
                        const errorMessage = `UNSUPPORTED_FILE_FORMAT: "${label}" (${mime}) cannot be analyzed directly.`;
                        resolver.tool = JSON.stringify({ toolUsed: "vision" });
                        return JSON.stringify({
                            error: errorMessage,
                            unsupportedFormat: true,
                            recoveryMessage: recoveryMessage(errorMessage),
                        });
                    }
                    let preparedContent = fileContent;
                    if (isConvertibleOfficeDocument(fileContent, fileParam)) {
                        preparedContent = await convertOfficeDocumentForAnalysis(fileContent, fileParam);
                    }
                    if (Number.isFinite(args.startSeconds) && Number.isFinite(args.endSeconds)) {
                        if (args.startSeconds < 0 || args.endSeconds <= args.startSeconds || !preparedContent.mimeType?.startsWith('video/')) {
                            throw new Error('Invalid video review interval');
                        }
                        preparedContent.videoMetadata = { startOffset: args.startSeconds + 's', endOffset: args.endSeconds + 's' };
                    }
                    fileContents.push(preparedContent);
                }
                
                // Do not let a partial attachment set look like a complete
                // review of all the files the caller requested.
                if (errors.length > 0 || fileContents.length === 0) {
                    const errorMessage = errors.length > 0 
                        ? errors.join('; ')
                        : 'No files found. Use FileCollection to find available files.';
                    resolver.tool = JSON.stringify({ toolUsed: "vision" });
                    return JSON.stringify({
                        error: errorMessage,
                        recoveryMessage: "Not all requested files could be loaded. Resolve the missing files with FileCollection, or explicitly request analysis of only the available files."
                    });
                }

                // Combine files and instructions in the same message so Gemini sees both together
                const messageContent = [...fileContents];
                if (args.detailedInstructions) {
                    messageContent.push({type: 'text', text: args.detailedInstructions});
                }

                cleanChatHistory.push({role: "user", content: messageContent});
            } else {
                resolver.tool = JSON.stringify({ toolUsed: "vision" });
                return JSON.stringify({
                    error: "No files were provided for analysis.",
                    recoveryMessage: "Provide a video, audio, or PDF file reference. Instructions alone cannot establish the contents of a file."
                });
            }

            // Use clean chat history instead of the full chat history
            args.chatHistory = cleanChatHistory;

            // Explicitly disable function calling - this tool is just for vision analysis, not tool calls
            // This prevents MALFORMED_FUNCTION_CALL errors
            const result = await runAllPrompts({ ...args, tool_choice: 'none' });

            // Check for errors in resolver (ModelExecutor logs errors here when it catches exceptions)
            if (Array.isArray(resolver.errors) ? resolver.errors.length > 0 : resolver.errors) {
                const errorMessages = Array.isArray(resolver.errors) 
                    ? resolver.errors.map(err => err.message || err)
                    : [resolver.errors.message || resolver.errors];

                const errorMessageStr = errorMessages.join('; ');
                logger.error(`Analyzer tool error: ${errorMessageStr}`);
                resolver.tool = JSON.stringify({ toolUsed: "vision" });
                return JSON.stringify({
                    error: errorMessageStr,
                    recoveryMessage: recoveryMessage(errorMessageStr),
                });
            }

            // Handle null response (can happen when ModelExecutor catches an error but doesn't log it)
            if (!result) {
                const errorMessage = 'Model execution returned null - the model request likely failed';
                logger.error(`Error in analyzer tool: ${errorMessage}`);
                resolver.tool = JSON.stringify({ toolUsed: "vision" });
                return JSON.stringify({
                    error: errorMessage,
                    recoveryMessage: recoveryMessage(errorMessage)
                });
            }

            resolver.tool = JSON.stringify({ toolUsed: "vision" });
            const finishReason = resolver?.pathwayResultData?.finishReason;
            if (typeof result === 'string' && (finishReason === 'length' || finishReason === 'content_filter')) {
                const reasonLabel = finishReason === 'content_filter'
                    ? 'content/recitation restriction'
                    : 'output token limit reached';
                return `${result}\n\n[INCOMPLETE ANALYSIS: Output stopped early (${reasonLabel}). Coverage is partial — do not present this as a complete transcript or full-file review.]`;
            }
            return result;
        } catch (e) {
            // Catch any errors from runAllPrompts or other operations
            const errorMessage = e?.message || e?.toString() || String(e);
            logger.error(`Error in analyzer tool: ${errorMessage}`);

            resolver.tool = JSON.stringify({ toolUsed: "vision" });
            return JSON.stringify({
                error: errorMessage,
                ...(/UNSUPPORTED_FILE_FORMAT|mimeType parameter with value .* not supported/i.test(errorMessage)
                    ? { unsupportedFormat: true }
                    : {}),
                recoveryMessage: recoveryMessage(errorMessage)
            });
        }
    }
}
