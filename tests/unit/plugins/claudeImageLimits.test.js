import test from "ava";
import sharp from "sharp";
import { randomBytes } from "node:crypto";
import Claude4VertexPlugin from "../../../server/plugins/claude4VertexPlugin.js";
import {
  prepareClaudeImage,
  CLAUDE_MAX_IMAGE_BYTES,
} from "../../../lib/claudeImageInput.js";
import { mockPathwayResolverMessages } from "../../helpers/mocks.js";

const { pathway, model } = mockPathwayResolverMessages;

test("a highly compressed image is bounded by dimensions even below the byte limit", async (t) => {
  const original = await sharp({
    create: { width: 9001, height: 8, channels: 3, background: "white" },
  }).png().toBuffer();
  const dataUrl = `data:image/png;base64,${original.toString("base64")}`;
  t.true(dataUrl.length < CLAUDE_MAX_IMAGE_BYTES);
  const output = await prepareClaudeImage(dataUrl);
  const metadata = await sharp(Buffer.from(output.source.data, "base64")).metadata();
  t.true(metadata.width <= 8000);
  t.true(metadata.height <= 8000);
  t.is((await sharp(original).metadata()).width, 9001);
});

test("native images nested in historical tool results receive dimension validation", async (t) => {
  const bytes = await sharp({
    create: { width: 8, height: 9001, channels: 3, background: "blue" },
  }).png().toBuffer();
  const plugin = new Claude4VertexPlugin(pathway, model);
  const output = await plugin.convertMessagesToClaudeVertex([
    { role: "user", content: "Read this screenshot." },
    { role: "assistant", content: [{ type: "tool_use", id: "view-tall", name: "ViewImages", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "view-tall", content: [
      { type: "image", source: { type: "base64", media_type: "image/png", data: bytes.toString("base64") } },
    ] }] },
  ]);
  const image = output.modifiedMessages.at(-1).content[0].content[0];
  t.is(image.type, "image");
  t.true((await sharp(Buffer.from(image.source.data, "base64")).metadata()).height <= 8000);
});

test("oversized image input is resized below the encoded limit without changing the attachment", async (t) => {
  const original = await sharp(randomBytes(2200 * 1800 * 3), {
    raw: { width: 2200, height: 1800, channels: 3 },
  })
    .png()
    .toBuffer();
  const input = `data:image/png;name=capture.png;base64,${original.toString("base64")}`;
  t.true(input.length > CLAUDE_MAX_IMAGE_BYTES);
  const plugin = new Claude4VertexPlugin(pathway, model);
  const messages = await plugin.convertMessagesToClaudeVertex([
    { role: "user", content: [{ type: "image_url", image_url: { url: input } }] },
  ]);
  const output = messages.modifiedMessages[0].content[0];
  t.is(output.type, "image");
  t.is(output.source.media_type, "image/jpeg");
  t.true(output.source.data.length < CLAUDE_MAX_IMAGE_BYTES);
  const dimensions = await sharp(
    Buffer.from(output.source.data, "base64"),
  ).metadata();
  t.is(dimensions.width, 2200);
  t.is(dimensions.height, 1800);
  t.is(Buffer.from(input.split(",")[1], "base64").compare(original), 0);
});

test("small images pass through unchanged and documents keep their separate limit", async (t) => {
  const plugin = new Claude4VertexPlugin(pathway, {
    ...model,
    maxImageSize: 30 * 1024 * 1024,
  });
  const bytes = await sharp({
    create: { width: 10, height: 10, channels: 3, background: "blue" },
  })
    .png()
    .toBuffer();
  const data = bytes.toString("base64");
  const output = await prepareClaudeImage(`data:image/png;base64,${data}`);
  t.is(output.source.data, data);
  t.is(plugin.getModelMaxImageSize(), CLAUDE_MAX_IMAGE_BYTES);
  t.is(plugin.getModelMaxDocumentSize(), 30 * 1024 * 1024);
});

test("an unprocessable oversized image remains an explicit limitation in a tool result", async (t) => {
  const plugin = new Claude4VertexPlugin(pathway, model);
  const output = await plugin.convertMessagesToClaudeVertex([
    { role: "user", content: "Inspect the attached image." },
    {
      role: "assistant",
      content: [
        { type: "tool_use", id: "view-1", name: "ViewImages", input: {} },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "view-1",
          content: [
            {
              type: "image",
              source: {
                type: "base64",
                media_type: "image/png",
                data: "A".repeat(CLAUDE_MAX_IMAGE_BYTES + 4),
              },
            },
          ],
        },
      ],
    },
  ]);
  const result = output.modifiedMessages.at(-1).content[0];
  t.is(result.type, "tool_result");
  t.is(result.tool_use_id, "view-1");
  t.is(result.content[0].type, "text");
  t.true(result.content[0].text.includes("have not been inspected"));
  t.false(JSON.stringify(output).includes("AAAA"));
});

test("PDFs larger than the image limit continue to use the document allowance", async (t) => {
  const plugin = new Claude4VertexPlugin(pathway, model);
  const data = Buffer.alloc(11 * 1024 * 1024, 65).toString("base64");
  const output = await plugin.convertMessagesToClaudeVertex([
    {
      role: "user",
      content: [
        {
          type: "document",
          source: { type: "base64", media_type: "application/pdf", data },
        },
      ],
    },
  ]);
  t.is(output.modifiedMessages[0].content[0].source.data, data);
});
