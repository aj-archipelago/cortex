// Map plugin type prefixes to categories
const TYPE_TO_CATEGORY = {
    REPLICATE: "image",
    VEO: "video",
    "OPENAI-DALLE": "image",
    "GEMINI-MUSIC": "audio",
    "GEMINI-TTS": "tts",
};

export function modelCatalogCategory(model) {
    if (model.metadata?.category) return model.metadata.category;
    const type = model.type;
    if (!type) return "chat";
    for (const [prefix, category] of Object.entries(TYPE_TO_CATEGORY)) {
        if (type.startsWith(prefix)) return category;
    }
    return "chat";
}
