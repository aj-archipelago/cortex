import { readDataUrlHeader } from "./dataUrlHeader.js";
import sharp from "sharp";

// Keep the encoded source below the provider's 10 MiB request-field limit.
// The original attachment is never changed; only the model input is resized.
export const CLAUDE_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const CLAUDE_MAX_IMAGE_DIMENSION = 8000;

export async function prepareClaudeImage(
  dataUrl,
  maxBytes = CLAUDE_MAX_IMAGE_BYTES,
) {
  const limit = Math.min(CLAUDE_MAX_IMAGE_BYTES, maxBytes);
  const header = readDataUrlHeader(dataUrl);
  if (!header?.base64 || !/^image\/[a-z0-9.+-]+$/.test(header.mediaType) || header.dataStart === dataUrl.length) {
    throw new Error("Invalid image data URL");
  }
  const { mediaType } = header;
  const data = dataUrl.slice(header.dataStart).replace(/\s/g, "");
  const bytes = Buffer.from(data, "base64");
  // A sparse screenshot can compress to a few KB while still exceeding the
  // provider's pixel dimensions. Inspect the header before the byte fast path.
  const metadata = await sharp(bytes, { limitInputPixels: 64 * 1024 * 1024 }).metadata();
  if (data.length <= limit && metadata.width > 0 && metadata.height > 0
      && metadata.width <= CLAUDE_MAX_IMAGE_DIMENSION
      && metadata.height <= CLAUDE_MAX_IMAGE_DIMENSION) {
    return {
      type: "image",
      source: { type: "base64", media_type: mediaType, data },
    };
  }
  for (const [dimension, quality] of [
    [4096, 90],
    [3072, 85],
    [2048, 80],
    [1536, 75],
  ]) {
    const resized = await sharp(bytes, { limitInputPixels: 64 * 1024 * 1024 })
      .rotate()
      .resize(dimension, dimension, { fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality })
      .toBuffer();
    const encoded = resized.toString("base64");
    if (encoded.length <= limit) {
      return {
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: encoded },
      };
    }
  }
  throw new Error("Image cannot fit within the provider size limit");
}

export const unavailableClaudeImage = () => ({
  type: "text",
  text: "[An attached image could not be prepared within the model image limits. Its contents have not been inspected. Ask for a smaller image or use the available file tools to create a smaller copy.]",
});
