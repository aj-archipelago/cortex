import imageGemini31 from "./image_gemini_31.js";

export default {
    ...imageGemini31,
    model: "gemini-nano-banana-3-image",
    inputParameters: {
        ...imageGemini31.inputParameters,
        background: "auto",
    },
};
