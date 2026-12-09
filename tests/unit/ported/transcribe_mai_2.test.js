import test from "ava";
import subvibe from "@aj-archipelago/subvibe";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
process.env.OPENAI_API_KEY ||= "test-openai-key";

const { buildMaiDefinition, callMaiTranscribe, MAI_TRANSCRIBE_2_MODEL } =
  await import("../../../pathways/transcribe_mai_15.js");
const { extractMaiWords, formatMaiWordResult } = await import(
  "../../../pathways/shared/transcribe_mai/words.js"
);

const response = {
  combinedPhrases: [{ text: "Hello world." }],
  phrases: [
    {
      text: "Hello world.",
      offsetMilliseconds: 1000,
      words: [
        { text: "Hello", offsetMilliseconds: 1200, durationMilliseconds: 300 },
        { text: "world.", offsetMilliseconds: 1900, durationMilliseconds: 500 },
      ],
    },
  ],
};

test.serial(
  "the Azure request sends MAI 2 and native timing with the uploaded file",
  async (t) => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), "mai2-request-"));
    const file = path.join(folder, "sample.wav");
    await fs.writeFile(file, "test-audio");
    const originalFetch = global.fetch;
    const originalKey = process.env.AZURE_SPEECH_KEY;
    const originalUrl = process.env.AZURE_SPEECH_TRANSCRIBE_URL;
    process.env.AZURE_SPEECH_KEY = "test-speech-key";
    process.env.AZURE_SPEECH_TRANSCRIBE_URL =
      "https://speech.example/transcribe";
    global.fetch = async (url, options) => {
      t.is(url, "https://speech.example/transcribe");
      t.is(options.headers["Ocp-Apim-Subscription-Key"], "test-speech-key");
      t.is(await options.body.get("audio").text(), "test-audio");
      t.deepEqual(JSON.parse(options.body.get("definition")).enhancedMode, {
        enabled: true,
        model: "MAI-Transcribe-2",
        modelOptions: { transcribeStyle: "verbatim", timestamps: "word" },
      });
      return new Response(JSON.stringify(response));
    };
    try {
      t.deepEqual(
        await callMaiTranscribe(file, {
          language: "ar",
          model: MAI_TRANSCRIBE_2_MODEL,
          wordTimestamps: true,
        }),
        response,
      );
    } finally {
      global.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.AZURE_SPEECH_KEY;
      else process.env.AZURE_SPEECH_KEY = originalKey;
      if (originalUrl === undefined)
        delete process.env.AZURE_SPEECH_TRANSCRIBE_URL;
      else process.env.AZURE_SPEECH_TRANSCRIBE_URL = originalUrl;
      await fs.rm(folder, { recursive: true });
    }
  },
);

test("MAI 2 requests verbatim word timing only for timed output", (t) => {
  t.deepEqual(
    JSON.parse(buildMaiDefinition("Arabic", MAI_TRANSCRIBE_2_MODEL, true)),
    {
      locales: ["ar"],
      enhancedMode: {
        enabled: true,
        model: "MAI-Transcribe-2",
        modelOptions: { transcribeStyle: "verbatim", timestamps: "word" },
      },
    },
  );
  const textRequest = JSON.parse(
    buildMaiDefinition("auto", MAI_TRANSCRIBE_2_MODEL),
  );
  t.false(Object.hasOwn(textRequest, "locales"));
  t.deepEqual(textRequest.enhancedMode.modelOptions, {
    transcribeStyle: "verbatim",
  });
});

test("native word offsets are relative to the chunk, not the phrase", (t) => {
  const words = extractMaiWords(response, 500);
  t.deepEqual(words, [
    { text: "Hello", start: 501.2, end: 501.5 },
    { text: "world.", start: 501.9, end: 502.4 },
  ]);
  const result = { text: "Hello world.", words };
  const vtt = formatMaiWordResult(result, {
    responseFormat: "vtt",
    wordTimestamped: true,
  });
  t.deepEqual(
    subvibe.parse(vtt).cues.map(({ startTime, endTime, text }) => ({
      startTime,
      endTime,
      text,
    })),
    [
      { startTime: 501200, endTime: 501500, text: "Hello" },
      { startTime: 501900, endTime: 502400, text: "world." },
    ],
  );
  t.is(formatMaiWordResult(result, { responseFormat: "text" }), "Hello world.");
  t.true(
    formatMaiWordResult(result, {
      responseFormat: "srt",
      maxWordsPerLine: 2,
    }).includes("Hello world."),
  );
});

test("missing and invalid native timing fail instead of manufacturing alignment", (t) => {
  for (const raw of [
    { combinedPhrases: [{ text: "Hello" }] },
    { phrases: [{ text: "Hello" }] },
    {
      phrases: [
        { text: "Hello", words: [{ text: "Hello", durationMilliseconds: 30 }] },
      ],
    },
    {
      phrases: [
        {
          text: "Hello",
          words: [
            { text: "Hello", offsetMilliseconds: 0, durationMilliseconds: -1 },
          ],
        },
      ],
    },
  ])
    t.throws(() => extractMaiWords(raw));
  t.throws(() => extractMaiWords(response, -1));
  t.throws(() =>
    formatMaiWordResult(
      { text: "Hello", words: [] },
      { responseFormat: "vtt" },
    ),
  );
});

test.serial('MAI retries only rate limits, preserving bytes and cancellation', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'mai-retry-'));
  const file = path.join(folder, 'audio.mp3');
  await fs.writeFile(file, 'ID3synthetic-audio');
  const previousFetch = global.fetch;
  const previousKey = process.env.AZURE_SPEECH_KEY;
  process.env.AZURE_SPEECH_KEY = 'test-key';
  try {
    let calls = 0;
    global.fetch = async (_url, options) => {
      calls++;
      t.is(options.body.get('audio').type, 'audio/mpeg');
      t.is(await options.body.get('audio').text(), 'ID3synthetic-audio');
      return calls < 3
        ? new Response('{}', { status: 429, headers: { 'retry-after': '0' } })
        : new Response(JSON.stringify(response));
    };
    t.deepEqual(await callMaiTranscribe(file, {}), response);
    t.is(calls, 3);
    calls = 0;
    global.fetch = async () => { calls++; return new Response('{"error":{"code":"invalid_audio","message":"Invalid audio"}}', { status: 400 }); };
    const error = await t.throwsAsync(callMaiTranscribe(file, {}));
    t.is(error.code, 'invalid_audio'); t.is(calls, 1);
    const ctrl = new AbortController();
    global.fetch = async () => { ctrl.abort(); return new Response('{}', { status: 429, headers: { 'retry-after': '30' } }); };
    await t.throwsAsync(callMaiTranscribe(file, { signal: ctrl.signal }), { name: 'AbortError' });
    global.fetch = async () => t.fail('Empty media must never reach the provider');
    await fs.writeFile(file, '');
    await t.throwsAsync(callMaiTranscribe(file, {}), { message: /input is empty/ });
    await fs.writeFile(file, '<html>Expired link</html>');
    await t.throwsAsync(callMaiTranscribe(file, {}), { message: /error document/ });
  } finally {
    global.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.AZURE_SPEECH_KEY;
    else process.env.AZURE_SPEECH_KEY = previousKey;
    await fs.rm(folder, { recursive: true });
  }
});
