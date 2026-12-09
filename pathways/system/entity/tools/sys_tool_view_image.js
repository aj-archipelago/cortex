// sys_tool_view_image.js
// Tool pathway that allows agents to view image files from the file collection
import logger from '../../../../lib/logger.js';
import {
    ensureShortLivedUrl,
    findFileInFileAccessPlan,
    normalizeFileAccessPlan,
} from '../../../../lib/fileUtils.js';
import { config } from '../../../../config.js';

const IMAGE_EXT_RE = /\.(jpg|jpeg|png|gif|bmp|webp|svg)(?:$|[?#])/i;

function isImageLike(fileRef, fileObj = {}) {
    const mimeType = fileObj.mimeType || fileObj.contentType || '';
    return mimeType.startsWith('image/') ||
        IMAGE_EXT_RE.test(fileObj.filename || fileObj.displayFilename || fileRef || fileObj.url || fileObj.gcs || '');
}

export default {
    prompt: [],
    timeout: 30,
    toolDefinition: {
        type: "function",
        icon: "👀",
        toolCost: 1,
        function: {
            name: "ViewImages",
            description: "View one or more image files from your file collection. This injects the images into the conversation so you can see them. Use this when you need to look at image files that are in your collection but not currently visible in the conversation.",
            parameters: {
                type: "object",
                properties: {
                    files: {
                        type: "array",
                        items: {
                            type: "string"
                        },
                        description: "Array of files to view. Prefer an exact blobPath, /workspace/files/... path, or URL returned by FileCollection. Explicit paths never fall back to a different file with the same name. For images in other local workspace directories, first copy them into the current chat's /workspace/files/chats/<chatId>/ folder and pass that exact path. Hashes and bare filenames are legacy fallbacks."
                    },
                    userMessage: {
                        type: "string",
                        description: "A user-friendly message that describes what you're doing with this tool"
                    }
                },
                required: ["files", "userMessage"]
            }
        }
    },

    executePathway: async ({args, runAllPrompts, resolver}) => {
        const { files } = args;

        if (!files || !Array.isArray(files) || files.length === 0) {
            return JSON.stringify({
                error: "Files parameter is required and must be a non-empty array of image file references from FileCollection.",
            });
        }

        const fileAccessPlan = normalizeFileAccessPlan(args.fileAccessPlan);
        if (fileAccessPlan.length === 0) {
            return JSON.stringify({
                error: "No file access scope is available for ViewImages in this request.",
            });
        }

        try {
            const fileHandlerUrl = config.get('whisperMediaApiUrl');

            const imageUrls = [];
            const errors = [];
            const foundFilenames = [];
            const results = new Array(files.length);
            const lookupFile = async (file) => {
                const localPath = typeof file === 'string'
                    ? file.trim().replace(/^file:\/\//i, '').replace(/\\/g, '/')
                    : '';
                if (/^\/workspace\//.test(localPath) && !localPath.startsWith('/workspace/files/')) {
                    return {
                        error: `Local workspace image is not in the file collection: ${file}. Copy this exact file to the current chat's /workspace/files/chats/<chatId>/ folder, then pass its full path. No filename fallback was used.`,
                    };
                }

                // Skip legacy Redis metadata enrichment on image lookups; CFH still
                // decodes blob displayFilename metadata and ensures GCS backup for
                // Gemini vision models within the 10s lookup budget.
                const transientErrors = [];
                const lookupOptions = {
                    fileHandlerUrl,
                    includeMetadata: false,
                    timeoutMs: 10000,
                    transientErrors,
                };
                let foundFile = await findFileInFileAccessPlan(file, fileAccessPlan, lookupOptions);
                if (!foundFile && transientErrors.length > 0) {
                    await new Promise((resolve) => setTimeout(resolve, 250));
                    foundFile = await findFileInFileAccessPlan(file, fileAccessPlan, lookupOptions);
                }

                if (!foundFile) {
                    if (transientErrors.length > 0) {
                        const lastError = transientErrors[transientErrors.length - 1];
                        return {
                            error: `Temporary storage lookup error for ${file} (${lastError}). The file may still exist — retry ViewImages shortly.`,
                        };
                    }
                    return {
                        error: `File not found at the supplied reference: ${file}. Use FileCollection to find its exact path.`,
                    };
                }

                // Check if it's an image by MIME type
                const mimeType = foundFile.mimeType || foundFile.contentType || '';
                const isImage = isImageLike(file, foundFile);

                if (!isImage) {
                    return {
                        error: `File "${foundFile.filename || file}" is not an image file (MIME type: ${mimeType || 'unknown'})`,
                    };
                }

                // Resolve to short-lived URL if possible
                const fileWithShortLivedUrl = await ensureShortLivedUrl(
                    foundFile,
                    fileHandlerUrl,
                    foundFile._contextId || null,
                );

                return {
                    image: {
                        type: "image_url",
                        url: fileWithShortLivedUrl.url,
                        gcs: fileWithShortLivedUrl.gcs,
                        image_url: { url: fileWithShortLivedUrl.url },
                        hash: fileWithShortLivedUrl.hash,
                        blobPath: foundFile.blobPath,
                        _contextId: foundFile._contextId,
                        mimeType: foundFile.mimeType || foundFile.contentType,
                        originalFilename: foundFile.filename || file
                    },
                    filename: foundFile.filename || file,
                };
            };

            let nextIndex = 0;
            await Promise.all(
                Array.from({ length: Math.min(4, files.length) }, async () => {
                    while (nextIndex < files.length) {
                        const index = nextIndex++;
                        results[index] = await lookupFile(files[index]);
                    }
                }),
            );

            for (const entry of results) {
                if (!entry) continue;
                if (entry.error) {
                    errors.push(entry.error);
                    continue;
                }
                imageUrls.push(entry.image);
                foundFilenames.push(entry.filename);
            }

            // If no images were found, return error
            if (imageUrls.length === 0) {
                return JSON.stringify({
                    error: `No valid images found. ${errors.join('; ')}`
                });
            }

            // Return the file info in a format that can be extracted as toolImages
            // This will be picked up by pathwayTools.js and added to toolImages
            resolver.tool = JSON.stringify({ toolUsed: "ViewImages" });
            
            const message = imageUrls.length === 1 
                ? `Image "${foundFilenames[0]}" is now available for viewing.`
                : `${imageUrls.length} image(s) (${foundFilenames.join(', ')}) are now available for viewing.`;

            return JSON.stringify({
                success: true,
                message: message,
                imageUrls: imageUrls,
                errors: errors.length > 0 ? errors : undefined
            });
        } catch (e) {
            logger.error(`Error in ViewImages tool: ${e}`);
            throw e;
        }
    }
};
