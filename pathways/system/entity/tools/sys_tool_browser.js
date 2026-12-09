// sys_tool_browser.js
// Tool pathway that handles web page content scraping functionality
import logger from '../../../../lib/logger.js';
import { config } from '../../../../config.js';
import { getSearchResultId } from '../../../../lib/util.js';
import { createBrowserService, browserErrorCode, archiveViewerNotice, archiveDocumentGuidance } from '../../../../lib/browserService.js';

const fetchBrowserPage = createBrowserService({ warn: details => logger.warn(JSON.stringify(details)), info: details => logger.info(JSON.stringify(details)) });

export default {
    prompt: [],
    timeout: 300,
    toolDefinition: {
        type: "function",
        icon: "🌍",
        function: {
            name: "FetchWebPageContent",
            description: `Fetch text and optionally a screenshot from a public HTTP or HTTPS webpage on port 80 or 443. HTTPS pages must have a valid certificate. Private networks, local files, sign-in sessions, and internal services are unavailable. If a page cannot be fetched, explain the error; do not bypass these restrictions. ${archiveDocumentGuidance}`,
            parameters: {
                type: "object",
                properties: {
                    url: {
                        type: "string",
                        description: "The complete URL of the webpage to fetch and analyze"
                    },
                    takeScreenshot: {
                        type: "boolean",
                        description: "Whether to include a screenshot of the webpage in the response - slower, but can be helpful for digging deeper if the text content is not enough to answer the question"
                    },
                    userMessage: {
                        type: "string",
                        description: "A user-friendly message that describes what you're doing with this tool"
                    }
                },
                required: ["url", "userMessage"]
            }
        }
    },

    executePathway: async ({args, runAllPrompts, resolver}) => {
        // Check if browser service URL is available
        const browserServiceUrl = config.get('browserServiceUrl');
        if (!browserServiceUrl) {
            throw new Error("Browser service is not available - missing CORTEX_BROWSER_URL configuration");
        }

        try {
            const data = await fetchBrowserPage(args, {
                requestId: resolver.requestId,
                baseUrl: browserServiceUrl,
                resourceId: config.get('browserServiceResourceId'),
                jinaApiKey: config.get('jinaApiKey'),
            });

            // Create a result object with the scraped content
            const result = {
                searchResultId: getSearchResultId(),
                title: "Webpage Content",
                url: data.url,
                content: data.text,
                documentNotice: archiveViewerNotice(data.text),
                error: data.error || undefined,
                source: data.source || 'browser',
                screenshot: args.takeScreenshot ? data.screenshot_base64 : undefined
            };

            resolver.tool = JSON.stringify({ toolUsed: "WebPageContent" });
            return JSON.stringify({ _type: "SearchResponse", value: [result] });
        } catch (e) {
            logger.error(`Error in browser tool: ${browserErrorCode(e)}`);
            throw e;
        }
    }
};
