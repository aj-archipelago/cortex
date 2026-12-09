// Compatibility entry point. The answering assistant now learns through StoreMemory.
export default {
    inputParameters: { chatHistory: [{role: '', content: []}], contextId: '', aiName: 'Jarvis', contextKey: '' },
    model: 'cortex-default-small-fast',
    requestLoggingDisabled: true,
    resolver: async () => '',
};
