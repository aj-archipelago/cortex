import subvibe from "@aj-archipelago/subvibe";
import { buildSegments, segmentsToCues } from "../transcribe_xai/segments.js";

export function extractMaiWords(response, offsetSeconds = 0) {
  if (!Number.isFinite(offsetSeconds) || offsetSeconds < 0)
    throw new Error("Invalid MAI transcription chunk offset");
  const phrases = response?.phrases || [];
  if (
    response?.combinedPhrases?.some((phrase) => phrase.text?.trim()) &&
    !phrases.length
  )
    throw new Error("MAI returned text without the requested word timestamps");
  return phrases.flatMap((phrase) => {
    if (phrase.text?.trim() && !phrase.words?.length)
      throw new Error(
        "MAI returned text without the requested word timestamps",
      );
    return (phrase.words || []).map((word) => {
      const start = word.offsetMilliseconds;
      const duration = word.durationMilliseconds;
      if (
        !Number.isFinite(start) ||
        !Number.isFinite(duration) ||
        start < 0 ||
        duration < 0
      )
        throw new Error("MAI returned invalid word timestamps");
      return {
        text: String(word.text ?? word.word ?? ""),
        start: start / 1000 + offsetSeconds,
        end: (start + duration) / 1000 + offsetSeconds,
      };
    });
  });
}

export function formatMaiWordResult({ text, words }, args = {}) {
  const format = String(args.responseFormat || "text").toLowerCase();
  if (format === "json") return JSON.stringify({ text, words });
  if (!["vtt", "srt"].includes(format) && !args.wordTimestamped) return text;
  if (text && !words.length)
    throw new Error("MAI returned text without the requested word timestamps");
  return subvibe.build(
    segmentsToCues(buildSegments(words, args)),
    format === "srt" ? "srt" : "vtt",
  );
}
