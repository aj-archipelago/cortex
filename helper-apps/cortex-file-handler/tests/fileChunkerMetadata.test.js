import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "ava";
import nock from "nock";

import CortexFileHandler from "../src/index.js";
import { processChunk, splitMediaFile } from "../src/fileChunker.js";

test("video after the audio ends adds no empty MP3 and a real short audio tail survives", async (t) => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "audio-tail-"));
  t.teardown(() => fs.rm(folder, { recursive: true, force: true }));
  const run = promisify(execFile);
  for (const [videoSeconds, audioSeconds] of [[11, 8], [8.5, 8.5]]) {
    const source = path.join(folder, `source-${audioSeconds}.mp4`);
    await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
      `color=size=16x16:rate=10:duration=${videoSeconds}`, "-f", "lavfi", "-i",
      `sine=sample_rate=16000:duration=${audioSeconds}`, "-c:v", "mpeg4", "-c:a", "aac", source]);
    const { chunkPromises, chunkOffsets, uniqueOutputPath } = await splitMediaFile(source, 4);
    t.teardown(() => fs.rm(uniqueOutputPath, { recursive: true, force: true }));
    t.deepEqual(chunkOffsets, [0, 4]);
    for (const chunk of chunkPromises) {
      await run("ffmpeg", ["-v", "error", "-i", chunk, "-f", "null", "-"]);
    }
    const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries",
      "format=duration", "-of", "csv=p=0", chunkPromises[1]]);
    t.true(Number(stdout) >= audioSeconds - 4);
  }
});

test("transcription chunks start with a readable MPEG frame after the ID3 tag", async (t) => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "chunk-metadata-"));
  t.teardown(() => fs.rm(folder, { recursive: true, force: true }));
  const source = path.join(folder, "tagged.mp3");
  const chunk = path.join(folder, "chunk.mp3");
  const xmp = "<fixture>" + "x".repeat(64 * 1024) + "</fixture>";

  await promisify(execFile)("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "sine=duration=0.2",
    "-metadata", "id3v2_priv.XMP=" + xmp, source,
  ]);
  t.true((await fs.readFile(source)).includes(xmp));

  await processChunk(source, chunk, 0, 0.2);
  const bytes = await fs.readFile(chunk);
  let audioOffset = 0;
  if (bytes.toString("ascii", 0, 3) === "ID3") {
    // ID3 stores the tag length in four seven-bit bytes after its flags.
    const tagLength = bytes.subarray(6, 10).reduce((size, byte) => size * 128 + byte, 0);
    audioOffset = 10 + tagLength;
  }
  t.is(bytes.readUInt16BE(audioOffset) & 0xffe0, 0xffe0);
  t.false(bytes.includes(xmp));
});

test("a streamed recording without a header duration transcribes through its final audio packet", async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "streamed-audio-"));
  t.teardown(() => fs.rm(folder, { recursive: true, force: true }));
  const source = path.join(folder, "recording.webm");
  const run = promisify(execFile);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=duration=3.5",
    "-c:a", "libopus", "-f", "webm", "-live", "1", source]);
  const probe = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "json", source]);
  t.falsy(Number(JSON.parse(probe.stdout).format.duration));
  const { chunkPromises, chunkOffsets, uniqueOutputPath } = await splitMediaFile(source, 2);
  t.teardown(() => fs.rm(uniqueOutputPath, { recursive: true, force: true }));
  t.deepEqual(chunkOffsets, [0, 2]);
  const tail = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", chunkPromises[1]]);
  t.true(Number(tail.stdout) >= 1.5);
});

test("a video-only file reports the missing audio track", async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "no-audio-"));
  t.teardown(() => fs.rm(folder, { recursive: true, force: true }));
  const source = path.join(folder, "silent.mp4");
  await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=size=16x16:rate=10:duration=1", "-an", "-c:v", "mpeg4", source]);
  await t.throwsAsync(splitMediaFile(source), { code: "NO_AUDIO_TRACK", message: /no audio track/ });
});

test("an audio track without packets returns 422 through the file handler", async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "empty-audio-"));
  t.teardown(() => fs.rm(folder, { recursive: true, force: true }));
  const source = path.join(folder, "empty.wav");
  await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "anullsrc",
    "-t", "0", "-c:a", "pcm_s16le", source]);
  const host = "https://media.example.test";
  const mock = nock(host).get("/empty.wav").reply(200, await fs.readFile(source));
  const context = { log() {} };
  await CortexFileHandler(context, {
    method: "GET", query: { uri: host + "/empty.wav", requestId: "empty-audio-fixture" },
  });
  t.true(mock.isDone());
  t.is(context.res.status, 422);
  t.regex(context.res.body, /could not determine the audio duration/i);
});

test("malformed recordings return 422 and upstream download failures remain server errors", async t => {
  const host = "https://media.example.test";
  for (const [path, downloadStatus, body, handlerStatus] of [
    ["/invalid.wav", 200, "invalid media fixture", 422],
    ["/offline.wav", 503, "upstream unavailable", 500],
  ]) {
    const mock = nock(host).get(path).reply(downloadStatus, body);
    const context = { log() {} };
    await CortexFileHandler(context, {
      method: "GET", query: { uri: host + path, requestId: "invalid-audio-fixture" },
    });
    t.true(mock.isDone());
    t.is(context.res.status, handlerStatus);
  }
});
