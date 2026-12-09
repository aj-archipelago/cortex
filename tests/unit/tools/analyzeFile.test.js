import test from 'ava';

process.env.WHISPER_MEDIA_API_URL = 'http://media-helper.test';
const { axios } = await import('../../../lib/requestExecutor.js');
const { default: pathway } = await import('../../../pathways/system/entity/tools/sys_tool_analyzefile.js');
const plan = [{ kind: 'chat', userContextId: 'user', chatId: 'chat', write: true }];

test.beforeEach(t => {
    t.context.get = axios.get;
    t.context.post = axios.post;
    t.context.docToPdf = process.env.DOC_TO_PDF_SERVICE_URL;
});
test.afterEach.always(t => {
    axios.get = t.context.get;
    axios.post = t.context.post;
    if (t.context.docToPdf === undefined) delete process.env.DOC_TO_PDF_SERVICE_URL;
    else process.env.DOC_TO_PDF_SERVICE_URL = t.context.docToPdf;
});

test.serial('instructions without attachments never reach the model', async t => {
    const result = JSON.parse(await pathway.executePathway({
        args: { detailedInstructions: 'Transcribe the entire interview', fileAccessPlan: plan },
        resolver: {}, runAllPrompts: () => t.fail('No attached evidence'),
    }));
    t.regex(result.error, /No files/);
});

test.serial('file references without an access plan never reach the model', async t => {
    const result = JSON.parse(await pathway.executePathway({
        args: { files: ['chats/chat/interview.mp3'] },
        resolver: {}, runAllPrompts: () => t.fail('No authorized attachment'),
    }));
    t.regex(result.error, /fileAccessPlan/);
});

test.serial('a missing attachment prevents a misleading partial multi-file analysis', async t => {
    axios.get = async url => {
        const blobPath = new URL(url).searchParams.get('blobPath');
        if (blobPath.endsWith('missing.mp3')) return { status: 404 };
        return { status: 200, data: {
            blobPath, url: `https://storage.test/${blobPath}`, contentType: 'audio/mpeg',
        } };
    };
    const result = JSON.parse(await pathway.executePathway({
        args: { files: ['chats/chat/available.mp3', 'chats/chat/missing.mp3'], fileAccessPlan: plan },
        resolver: {}, runAllPrompts: () => t.fail('Partial files must not look complete'),
    }));
    t.regex(result.error, /missing\.mp3/);
    t.regex(result.recoveryMessage, /Not all requested files/);
});

test.serial('an authorized attachment still reaches the analyzer with the requested instructions', async t => {
    axios.get = async url => {
        const blobPath = new URL(url).searchParams.get('blobPath');
        return { status: 200, data: {
            blobPath, url: `https://storage.test/${blobPath}`, contentType: 'audio/mpeg',
        } };
    };
    let calls = 0;
    const result = await pathway.executePathway({
        args: { file: 'chats/chat/interview.mp3', fileAccessPlan: plan, detailedInstructions: 'Review 00:00–00:30' },
        resolver: {}, runAllPrompts: async args => {
            calls++;
            t.is(args.tool_choice, 'none');
            const content = args.chatHistory[0].content;
            t.true(content.some(item => item.type === 'text' && item.text === 'Review 00:00–00:30'));
            t.true(content.some(item => item.type !== 'text'));
            return 'No audible speech in the reviewed interval.';
        },
    });
    t.is(calls, 1);
    t.is(result, 'No audible speech in the reviewed interval.');
});

for (const [message, expected] of [
    ['Cannot fetch content from the provided URL. URL_REJECTED', /cause is unknown/i],
    ['Cannot fetch content from the provided URL: BLOCKED_URL', /provider blocked/i],
    ['INVALID_ARGUMENT', /request parameters/i],
    ['URL_REJECTED-REJECTED_SCHEDULE_TIME_OVER_DEADLINE', /timed out while downloading/i],
]) {
    test.serial('analyzer reports ' + message, async t => {
        const result = JSON.parse(await pathway.executePathway({
            args: { files: ['https://www.youtube.com/watch?v=abcdefghijk'], fileAccessPlan: plan },
            resolver: { errors: [new Error(message)] }, runAllPrompts: async () => null,
        }));
        t.regex(result.recoveryMessage, expected);
    });
}

test.serial('an expired scoped link cannot reach the model after a failed renewal', async t => {
    const blobPath = 'chats/chat/report.pdf';
    const expired = 'https://example.blob.core.windows.net/files/' + blobPath + '?sig=test&se=2020-01-01T00:00:00Z';
    let calls = 0;
    axios.get = async () => ++calls === 1
        ? { status: 200, data: { blobPath, url: expired } }
        : { status: 404 };
    const result = JSON.parse(await pathway.executePathway({
        args: { files: [blobPath], fileAccessPlan: plan }, resolver: {},
        runAllPrompts: () => t.fail('expired URL dispatched'),
    }));
    t.regex(result.recoveryMessage, /expired and could not be renewed/i);
});

test.serial('watch and shorts links reach the configured Gemini vision adapter together', async t => {
    const { default: Vision } = await import('../../../server/plugins/gemini3ReasoningVisionPlugin.js');
    const adapter = new Vision(pathway, { name: pathway.model, type: 'GEMINI-3-REASONING-VISION' });
    const files = ['https://www.youtube.com/watch?v=aaaaaaaaaaa', 'https://www.youtube.com/shorts/bbbbbbbbbbb'];
    const result = await pathway.executePathway({
        args: { files, fileAccessPlan: plan, detailedInstructions: 'Review both clips.' },
        resolver: {}, runAllPrompts: async args => {
            const { modifiedMessages } = adapter.convertMessagesToGemini(args.chatHistory);
            const parts = modifiedMessages.flatMap(message => message.parts);
            t.deepEqual(parts.flatMap(part => part.fileData ? [part.fileData.fileUri] : []), files);
            return 'Both references supplied';
        },
    });
    t.is(result, 'Both references supplied');
});

test.serial('the configured Gemini adapter sends the saved video window', async t => {
    const { default: Vision } = await import('../../../server/plugins/gemini3ReasoningVisionPlugin.js');
    const adapter = new Vision(pathway, { name: pathway.model, type: 'GEMINI-3-REASONING-VISION' });
    axios.get = async url => ({
        status: 200, data: { blobPath: new URL(url).searchParams.get('blobPath'), url: 'https://example.com/movie.mp4', contentType: 'video/mp4' },
    });
    const result = await pathway.executePathway({
        args: { files: ['chats/chat/movie.mp4'], fileAccessPlan: plan, startSeconds: 600, endSeconds: 930 },
        resolver: {}, runAllPrompts: async args => {
            const { modifiedMessages } = adapter.convertMessagesToGemini(args.chatHistory);
            const video = modifiedMessages.flatMap(message => message.parts).find(part => part.fileData);
            t.deepEqual(video.videoMetadata, {startOffset: '600s', endOffset: '930s'});
            return 'Reviewed the requested window';
        },
    });
    t.is(result, 'Reviewed the requested window');
});

test.serial('Office documents (.docx, .doc, .pptx) convert to inline PDF for Gemini when DOC_TO_PDF_SERVICE_URL is configured', async t => {
    const { default: Vision } = await import('../../../server/plugins/gemini3ReasoningVisionPlugin.js');
    const adapter = new Vision(pathway, { name: pathway.model, type: 'GEMINI-3-REASONING-VISION' });
    process.env.DOC_TO_PDF_SERVICE_URL = 'https://doc-to-pdf.test';
    const fakePdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF');
    const convertedRequests = [];
    axios.get = async url => ({
        status: 200,
        data: {
            blobPath: new URL(url).searchParams.get('blobPath'),
            url: 'https://storage.test/chats/chat/brief.docx?sv=2025&sig=abc',
            contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        },
    });
    axios.post = async (url, body) => {
        convertedRequests.push({ url, body });
        return { status: 200, data: fakePdf };
    };
    const result = await pathway.executePathway({
        args: { files: ['chats/chat/brief.docx'], fileAccessPlan: plan, detailedInstructions: 'Summarize the Word document.' },
        resolver: {},
        runAllPrompts: async args => {
            const { modifiedMessages } = adapter.convertMessagesToGemini(args.chatHistory);
            const parts = modifiedMessages.flatMap(message => message.parts);
            const pdfPart = parts.find(part => part.inlineData);
            t.truthy(pdfPart);
            t.is(pdfPart.inlineData.mimeType, 'application/pdf');
            t.is(pdfPart.inlineData.data, fakePdf.toString('base64'));
            return 'Word document summarized.';
        },
    });
    t.is(result, 'Word document summarized.');
    t.is(convertedRequests.length, 1);
    t.is(convertedRequests[0].url, 'https://doc-to-pdf.test/convert');
    t.is(convertedRequests[0].body.uri, 'https://storage.test/chats/chat/brief.docx?sv=2025&sig=abc');
});

test.serial('Office documents fall back to cortex-file-handler text extraction when DOC_TO_PDF_SERVICE_URL fails', async t => {
    process.env.DOC_TO_PDF_SERVICE_URL = 'https://doc-to-pdf.test';
    axios.post = async () => ({ status: 500, data: null });
    axios.get = async url => {
        const parsed = new URL(url);
        if (parsed.searchParams.get('uri')) {
            return { status: 200, data: ['# Week 11 Deck', 'Slide 1: Key milestones'] };
        }
        return {
            status: 200,
            data: {
                blobPath: parsed.searchParams.get('blobPath'),
                url: 'https://storage.test/chats/chat/week11.pptx?sv=2025&sig=abc',
                contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
            },
        };
    };
    const result = await pathway.executePathway({
        args: { files: ['chats/chat/week11.pptx'], fileAccessPlan: plan, detailedInstructions: 'Review slides.' },
        resolver: {},
        runAllPrompts: async args => {
            const content = args.chatHistory[0].content;
            t.true(content.every(item => item.type === 'text'));
            t.true(content.some(item => item.text.includes('Slide 1: Key milestones')));
            return 'Slides reviewed.';
        },
    });
    t.is(result, 'Slides reviewed.');
});

test.serial('pre-converted Office records use the converted markdown MIME type instead of the original .docx MIME type', async t => {
    delete process.env.DOC_TO_PDF_SERVICE_URL;
    axios.get = async url => ({
        status: 200,
        data: {
            blobPath: new URL(url).searchParams.get('blobPath'),
            url: 'https://storage.test/chats/chat/notes.docx',
            contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            converted: {
                url: 'https://storage.test/chats/chat/notes.md',
                shortLivedUrl: 'https://storage.test/chats/chat/notes.md?sv=2025&se=2099-01-01T00:00:00Z',
                mimeType: 'text/markdown',
            },
        },
    });
    const result = await pathway.executePathway({
        args: { files: ['chats/chat/notes.docx'], fileAccessPlan: plan, detailedInstructions: 'Read notes.' },
        resolver: {},
        runAllPrompts: async args => {
            const filePart = args.chatHistory[0].content.find(item => item.type === 'image_url');
            t.truthy(filePart);
            t.is(filePart.mimeType, 'text/markdown');
            t.regex(filePart.url, /notes\.md/);
            return 'Notes read.';
        },
    });
    t.is(result, 'Notes read.');
});

test.serial('unsupported archive files (.zip) fail fast with unsupportedFormat before calling Gemini', async t => {
    axios.get = async url => ({
        status: 200,
        data: {
            blobPath: new URL(url).searchParams.get('blobPath'),
            url: 'https://storage.test/chats/chat/bundle.zip',
            contentType: 'application/zip',
        },
    });
    const result = JSON.parse(await pathway.executePathway({
        args: { files: ['chats/chat/bundle.zip'], fileAccessPlan: plan, detailedInstructions: 'Review bundle.' },
        resolver: {},
        runAllPrompts: () => t.fail('Unsupported archive must not reach Gemini'),
    }));
    t.true(result.unsupportedFormat);
    t.regex(result.error, /UNSUPPORTED_FILE_FORMAT/);
    t.regex(result.recoveryMessage, /ZIP/i);
});

test.serial('early truncation or content_filter finishReason appends an explicit INCOMPLETE ANALYSIS warning', async t => {
    for (const [finishReason, expected] of [
        ['content_filter', /INCOMPLETE ANALYSIS.*content\/recitation restriction/i],
        ['length', /INCOMPLETE ANALYSIS.*output token limit reached/i],
    ]) {
        const resolver = { pathwayResultData: { finishReason } };
        const result = await pathway.executePathway({
            args: { files: ['https://www.youtube.com/watch?v=xOBY0LpAGcM'], fileAccessPlan: plan, detailedInstructions: 'Transcribe.' },
            resolver,
            runAllPrompts: async () => 'Opening few words...',
        });
        t.regex(result, /Opening few words\.\.\./);
        t.regex(result, expected);
    }

    const normal = await pathway.executePathway({
        args: { files: ['https://www.youtube.com/watch?v=xOBY0LpAGcM'], fileAccessPlan: plan, detailedInstructions: 'Summarize.' },
        resolver: { pathwayResultData: { finishReason: 'stop' } },
        runAllPrompts: async () => 'Complete summary.',
    });
    t.is(normal, 'Complete summary.');
});
