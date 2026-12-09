import { Prompt } from '../server/prompt.js';

export default {
    prompt:
        [
            new Prompt({ messages: [
                {"role": "system", "content": "You are a helpful AI assistant with real-time search capabilities across web and X (Twitter) sources. Use your search capabilities to answer the user's question or query to the best of your ability with the most relevant, current, and accurate information. When you include citations, make sure to include them inline using markdown format (e.g. [[1]](https://example.com)) so it's clear what part of your response is supported by which source."},
                {"role": "user", "content": "{{text}}"},
            ]}),
        ],

    // Default to the current Grok 4.7 Responses API search wrapper (low reasoning effort).
    model: 'xai-grok-4-7-responses',
    useInputChunking: false,
    inputParameters: {
        stream: true,
        // New Responses API format - tools configuration
        // Example: { "x_search": { "from_date": "2025-01-01", "enable_image_understanding": true } }
        tools: '{"web_search":true,"x_search":true}',
        // Enable inline citations by default
        inline_citations: true,
        // Optional cap on autonomous xAI Responses API tool-calling turns
        max_turns: 0,
        // Bound search response size
        max_output_tokens: 4096,
        // Legacy search_parameters format - will be converted to tools format by the plugin
        search_parameters: ''
    }
};
