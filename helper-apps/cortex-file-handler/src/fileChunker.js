import fs from "fs";
import http from "http";
import https from "https";
import os from "os";
import path from "path";
import { Transform } from "stream";
import { pipeline } from "stream/promises";
import { promisify } from "util";

import axios from "axios";
import ffmpeg from "fluent-ffmpeg";
import { v4 as uuidv4 } from "uuid";

import { ensureEncoded } from "./helper.js";
import { generateShortId } from "./utils/filenameUtils.js";

const ffmpegProbe = promisify(ffmpeg.ffprobe);

// Temp file management
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const tempDirectories = new Map(); // dir -> { createdAt, requestId }

// Temp directory cleanup
async function cleanupTempDirectories() {
  for (const [dir, info] of tempDirectories) {
    try {
      // Cleanup directories older than 1 hour
      if (Date.now() - info.createdAt > 60 * 60 * 1000) {
        await fs.promises.rm(dir, { recursive: true, force: true });
        tempDirectories.delete(dir);
        console.log(`Cleaned up old temp directory: ${dir}`);
      }
    } catch (err) {
      // Directory might be gone
      tempDirectories.delete(dir);
    }
  }
}

// Setup periodic cleanup (only in production, not during tests)
if (process.env.NODE_ENV !== 'test') {
  setInterval(async () => {
    try {
      await cleanupTempDirectories();
    } catch (err) {
      console.error("Error during periodic cleanup:", err);
    }
  }, CLEANUP_INTERVAL_MS);
}

// Process a single chunk with streaming and progress tracking
export async function processChunk(inputPath, outputFileName, start, duration) {
  return new Promise((resolve, reject) => {
    const command = ffmpeg(inputPath)
      .seekInput(start)
      .duration(duration)
      .format("mp3")
      .noVideo()
      .audioCodec("libmp3lame")
      .audioBitrate(128)
      // The MP3 muxer cannot backpatch copied ID3 metadata on a pipe.
      // With tags disabled, an empty output means ffmpeg emitted no audio frames.
      .outputOptions("-map_metadata", "-1", "-id3v2_version", "0")
      .on("start", () => {
        console.log(`Processing chunk: ${start}s -> ${start + duration}s`);
      })
      .on("progress", (progress) => {
        if (progress.percent) {
          console.log(`Chunk progress: ${progress.percent}%`);
        }
      })
      .on("error", (err, stdout, stderr) => {
        console.error("FFmpeg error:", err.message);
        if (stdout) console.log("FFmpeg stdout:", stdout);
        if (stderr) console.error("FFmpeg stderr:", stderr);
        reject(err);
      })
      .on("end", () => {
        console.log(`Chunk complete: ${outputFileName}`);
        // ffmpeg completion precedes destination flush under backpressure.
        // The pipeline completion below owns the success receipt.
      });

    // Use pipeline for better error handling and backpressure
    pipeline(
      command,
      fs.createWriteStream(outputFileName, { highWaterMark: 4 * 1024 * 1024 }), // 4MB chunks
    ).then(() => resolve(outputFileName), reject);
  });
}

const generateUniqueFolderName = () => {
  const uniqueFolderName = uuidv4();
  const tempFolderPath = os.tmpdir();
  return path.join(tempFolderPath, uniqueFolderName);
};

async function downloadFile(url, outputPath) {
  try {
    const agent = {
      http: new http.Agent({
        keepAlive: true,
        maxSockets: 10,
        maxFreeSockets: 10,
        timeout: 60000,
      }),
      https: new https.Agent({
        keepAlive: true,
        maxSockets: 10,
        maxFreeSockets: 10,
        timeout: 60000,
      }),
    };

    // Use the original URL without any decoding
    const response = await axios.get(url, {
      responseType: "stream",
      timeout: 30000,
      maxContentLength: Infinity,
      decompress: true,
      httpAgent: agent.http,
      httpsAgent: agent.https,
      maxRedirects: 5,
      validateStatus: (status) => status >= 200 && status < 300,
    });

    // Use pipeline for better error handling and memory management
    await pipeline(
      response.data,
      fs.createWriteStream(outputPath, { highWaterMark: 4 * 1024 * 1024 }), // 4MB chunks
    );

    if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
      throw new Error("Download failed or file is empty");
    }
  } catch (error) {
    if (fs.existsSync(outputPath)) {
      fs.unlinkSync(outputPath);
    }
    throw error;
  }
}

// Streamed recordings can have audio packets but no duration in their header.
// Copy packets to the null muxer to measure the timeline without re-encoding.
async function audioDuration(inputPath, metadata) {
  const containerSeconds = Number(metadata?.format?.duration);
  if (Number.isFinite(containerSeconds) && containerSeconds > 0) return containerSeconds;

  let seconds = 0;
  await new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .noVideo()
      .audioCodec("copy")
      .format("null")
      .outputOptions("-nostats", "-progress", "pipe:2")
      .output(os.devNull)
      .on("stderr", (line) => {
        const match = /^out_time_us=(\d+)$/.exec(line);
        if (match) seconds = Number(match[1]) / 1e6;
      })
      .on("error", reject)
      .on("end", resolve)
      .run();
  });
  if (Number.isFinite(seconds) && seconds > 0) return seconds;
  throw Object.assign(new Error("Could not determine the audio duration for transcription."), {
    code: "INVALID_MEDIA_DURATION",
  });
}

async function splitMediaFile(
  inputPath,
  chunkDurationInSeconds = 500,
  requestId = uuidv4(),
  chunkOverlapSeconds = 0,
) {
  let tempPath = null;
  let uniqueOutputPath = null;
  let inputStream = null;

  try {
    uniqueOutputPath = generateUniqueFolderName();
    fs.mkdirSync(uniqueOutputPath, { recursive: true });

    tempDirectories.set(uniqueOutputPath, {
      createdAt: Date.now(),
      requestId,
    });

    // Handle URL downloads with streaming
    const isUrl = /^(https?|ftp):\/\/[^\s/$.?#].[^\s]*$/i.test(inputPath);
    if (isUrl) {
      const urlObj = new URL(ensureEncoded(inputPath));
      // Use LLM-friendly naming for temp files instead of original filename
      const fileExtension = path.extname(urlObj.pathname) || ".mp3";
      const shortId = generateShortId();
      const tempFileName = `${shortId}${fileExtension}`;
      tempPath = path.join(uniqueOutputPath, tempFileName);
      console.log("Downloading file to:", tempPath);
      await downloadFile(inputPath, tempPath);
      inputPath = tempPath;
    }

    inputPath = path.resolve(inputPath);
    if (!fs.existsSync(inputPath)) {
      throw new Error(`Input file not found: ${inputPath}`);
    }

    // Use a larger chunk size for better throughput while still managing memory
    inputStream = fs.createReadStream(inputPath, {
      highWaterMark: 4 * 1024 * 1024, // 4MB chunks
      autoClose: true,
    });

    console.log("Probing file:", inputPath);
    const metadata = await ffmpegProbe(inputPath);
    if (Array.isArray(metadata.streams) && !metadata.streams.some(stream => stream.codec_type === "audio")) {
      throw Object.assign(new Error("This media file has no audio track to transcribe."), { code: "NO_AUDIO_TRACK" });
    }

    if (!Number.isFinite(chunkDurationInSeconds) || chunkDurationInSeconds <= 0) {
      throw new Error("Chunk duration must be a positive number");
    }
    const duration = await audioDuration(inputPath, metadata);
    const numChunks = Math.max(
      1,
      Math.ceil((duration - 1) / chunkDurationInSeconds),
    );
    if (numChunks > 0xffffffff) {
      throw Object.assign(new Error("The media duration exceeds the supported transcription range."), {
        code: "INVALID_MEDIA_DURATION",
      });
    }
    const overlapSeconds = Math.max(
      0,
      Math.min(Number(chunkOverlapSeconds) || 0, chunkDurationInSeconds / 2),
    );
    console.log(
      `Processing ${numChunks} chunks of ${chunkDurationInSeconds} seconds each`,
    );

    // Generate filename once for all chunks
    // Since we're converting to MP3 format for transcription, use .mp3 extension
    const chunkBaseId = generateShortId();
    const chunkBaseName = `${chunkBaseId}.mp3`;

    const chunkResults = new Array(numChunks); // Pre-allocate array to maintain order
    const chunkOffsets = new Array(numChunks); // Pre-allocate offsets array

    // Process chunks in parallel with a concurrency limit
    const CONCURRENT_CHUNKS = Math.min(3, os.cpus().length); // Use CPU count to determine concurrency
    const chunkPromises = [];

    for (let i = 0; i < numChunks; i += CONCURRENT_CHUNKS) {
      const chunkBatch = [];
      for (let j = 0; j < CONCURRENT_CHUNKS && i + j < numChunks; j++) {
        const chunkIndex = i + j;
        // Use the same base filename for all chunks
        const outputFileName = path.join(
          uniqueOutputPath,
          `chunk-${chunkIndex + 1}-${chunkBaseName}`,
        );
        const idealOffset = chunkIndex * chunkDurationInSeconds;
        const offset = Math.max(
          0,
          idealOffset - (chunkIndex > 0 ? overlapSeconds : 0),
        );
        // The count folds a tail of up to one second into the last chunk.
        const chunkEnd = chunkIndex === numChunks - 1
          ? duration
          : (chunkIndex + 1) * chunkDurationInSeconds;
        const chunkLength = Math.max(0.1, chunkEnd - offset);

        chunkBatch.push(
          processChunk(
            inputPath,
            outputFileName,
            offset,
            chunkLength,
          )
            .then(async (result) => {
              // A video's timeline can extend beyond its last audio packet.
              if ((await fs.promises.stat(result)).size === 0) return;
              chunkResults[chunkIndex] = result; // Store in correct position
              chunkOffsets[chunkIndex] = offset; // Store offset in correct position
              console.log(`Completed chunk ${chunkIndex + 1}/${numChunks}`);
              return result;
            })
            .catch((error) => {
              console.error(
                `Failed to process chunk ${chunkIndex + 1}:`,
                error,
              );
              return null;
            }),
        );
      }

      // Wait for the current batch to complete before starting the next
      await Promise.all(chunkBatch);
    }

    // Filter out any failed chunks
    const validChunks = chunkResults.filter(Boolean);
    const validOffsets = chunkOffsets.filter((_, index) => chunkResults[index]);

    if (validChunks.length === 0) {
      throw new Error("No chunks were successfully processed");
    }

    return {
      chunkPromises: validChunks,
      chunkOffsets: validOffsets,
      uniqueOutputPath,
      chunkBaseName, // Return the base filename for consistent naming
    };
  } catch (err) {
    if (uniqueOutputPath && fs.existsSync(uniqueOutputPath)) {
      try {
        fs.rmSync(uniqueOutputPath, { recursive: true, force: true });
        tempDirectories.delete(uniqueOutputPath);
      } catch (cleanupErr) {
        console.error("Error during cleanup:", cleanupErr);
      }
    }
    if (err.code === "NO_AUDIO_TRACK" || err.code === "INVALID_MEDIA_DURATION") throw err;
    if (/^ff(?:mpeg|probe) exited with code /.test(err.message) &&
        /: Invalid data found when processing input\s*$/m.test(err.message)) {
      throw Object.assign(new Error("Error processing media file: The recording contains invalid media data."), {
        code: "INVALID_MEDIA",
      });
    }
    console.error("Error in splitMediaFile:", err);
    throw new Error(`Error processing media file: ${err.message}`);
  } finally {
    if (inputStream) {
      try {
        inputStream.destroy();
      } catch (err) {
        console.error("Error closing input stream:", err);
      }
    }
  }
}

export { splitMediaFile, downloadFile };
