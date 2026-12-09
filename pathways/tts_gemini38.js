import ttsGemini from "./tts_gemini.js";

// Model selection must reach the adapter so Flash and Flash-Lite remain distinct.
const { model, ...pathway } = ttsGemini;
export default {
    ...pathway,
    inputParameters: {
        ...ttsGemini.inputParameters,
        model: "google-gemini-3.8-flash-tts",
        styleInstruction: "",
    },
};
