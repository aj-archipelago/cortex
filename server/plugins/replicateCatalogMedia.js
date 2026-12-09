// Contracts checked against the authenticated Replicate model schemas on 2026-10-25.
// Keep caller fields explicit; never forward an arbitrary provider input object.
export function buildCatalogMediaInput(modelId, prompt = "", p = {}) {
    const supported = new Set([
        "replicate-flux-3-image", "replicate-grok-imagine-image-2", "replicate-grok-imagine-video-1.5",
        "replicate-runway-gen-4.5", "replicate-runway-aleph-2", "replicate-kling-v3-video",
        "replicate-kling-v3-omni-video", "replicate-kling-v3-motion-control", "replicate-grok-tts",
        "replicate-flux-video-upscale", "replicate-topaz-dust-and-scratch-v2", "replicate-topaz-image-colorization",
        "replicate-gemini-omni-1.1", "replicate-gemini-omni-1.2-flash",
    ]);
    if (!supported.has(modelId)) return null;
    const images = (p.inputImages || []).filter(Boolean);
    const videos = (p.inputVideos || []).filter(Boolean);
    const audios = (p.inputAudio || []).filter(Boolean);
    const clean = object => Object.fromEntries(Object.entries(object).filter(([, v]) => v !== undefined && v !== null && v !== ""));
    const pick = (value, choices, fallback) => {
        if (value === undefined || value === null || value === "") return fallback;
        if (!choices.includes(value)) throw new Error(`Unsupported value '${value}'; expected ${choices.join(", ")}`);
        return value;
    };
    const number = (value, min, max, fallback, integer = false) => {
        const n = value === undefined || value === null || value === "" ? fallback : Number(value);
        if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) throw new Error(`Expected ${integer ? "an integer" : "a number"} from ${min} to ${max}`);
        return n;
    };
    const inputCounts = (imageMin, imageMax, videoMin = 0, videoMax = 0) => {
        if (images.length < imageMin || images.length > imageMax || videos.length < videoMin || videos.length > videoMax || audios.length) {
            throw new Error(`${modelId} requires ${imageMin}-${imageMax} images, ${videoMin}-${videoMax} videos, and no audio references`);
        }
    };
    const requirePrompt = (max = Infinity) => {
        if (!prompt?.trim() || prompt.length > max) throw new Error(`${modelId} requires a text prompt of at most ${max} characters`);
    };
    const seed = Number.isInteger(p.seed) && p.seed >= 0 ? p.seed : undefined;
    const imageFormat = () => pick(p.outputFormat, ["jpg", "png"], "png");
    switch (modelId) {
        case "replicate-gemini-omni-1.1":
        case "replicate-gemini-omni-1.2-flash": {
            const is12 = modelId === "replicate-gemini-omni-1.2-flash";
            requirePrompt(); inputCounts(0, is12 ? 6 : 10, 0, 1);
            const roles = p.inputImageRoles || [];
            const frames = roles.some(role => ["start_frame", "end_frame"].includes(role));
            if (videos.length && images.length) throw new Error("Omni video editing cannot be combined with image references");
            if (roles.length > images.length || roles.some(role => role && !["start_frame", "end_frame", "reference"].includes(role))) throw new Error("Unsupported Omni image role");
            if (frames && (roles.length !== images.length || roles.some(role => !["start_frame", "end_frame"].includes(role)) || roles.filter(role => role === "start_frame").length !== 1 || roles.filter(role => role === "end_frame").length > 1)) throw new Error("Omni interpolation requires a start frame and optional end frame, without other references");
            return clean({ prompt, video: videos[0],
                duration: is12 && !videos.length ? number(p.duration, 3, roles.includes("end_frame") ? 10 : 15, 10, true) : undefined,
                ...(frames ? { image: images[roles.indexOf("start_frame")], last_frame: images[roles.indexOf("end_frame")] } : { reference_images: images }),
                resolution: pick(p.resolution, ["360p", "720p", "1080p", "4k"], "720p"),
                aspect_ratio: is12 && videos.length ? undefined : pick(p.aspectRatio, ["16:9", "9:16"], "16:9") });
        }
        case "replicate-flux-3-image":
            requirePrompt(); inputCounts(0, 10);
            return clean({ prompt, images, grounding: p.webGrounding ?? true,
                resolution: pick(p.resolution, ["768sq", "1k", "1.5k", "2k", "4k"], "1k"),
                aspect_ratio: pick(p.aspectRatio, ["auto", "21:9", "2:1", "16:9", "3:2", "7:5", "4:3", "5:4", "1:1", "4:5", "3:4", "5:7", "2:3", "9:16", "1:2", "9:21"], "auto"),
                output_format: pick(p.outputFormat, ["webp", "jpg", "png"], "png"),
                output_quality: number(p.outputQuality, 0, 100, 80, true), safety_tolerance: 2 });
        case "replicate-grok-imagine-image-2":
            requirePrompt(); inputCounts(0, 1);
            return clean({ prompt, image: images[0], quality: pick(p.quality, ["low", "medium"], "medium"),
                resolution: pick(p.resolution, ["1k", "2k"], "1k"),
                aspect_ratio: pick(p.aspectRatio, ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "2:1", "1:2", "19.5:9", "9:19.5", "20:9", "9:20", "auto"], "1:1") });
        case "replicate-grok-imagine-video-1.5":
            requirePrompt(); inputCounts(1, 1);
            return { prompt, image: images[0], duration: number(p.duration, 1, 15, 5, true),
                resolution: pick(p.resolution, ["720p", "480p"], "720p"),
                aspect_ratio: pick(p.aspectRatio, ["auto", "16:9", "4:3", "1:1", "9:16", "3:4", "3:2", "2:3"], "auto") };
        case "replicate-runway-gen-4.5":
            requirePrompt(); inputCounts(0, 1);
            return clean({ prompt, image: images[0], seed, duration: pick(p.duration, [5, 10], 5),
                aspect_ratio: pick(p.aspectRatio, ["16:9", "9:16", "4:3", "3:4", "1:1", "21:9"], "16:9") });
        case "replicate-runway-aleph-2": {
            requirePrompt(); inputCounts(0, 5, 1, 1);
            let positions = p.keyframePositions;
            if (typeof positions === "string" && positions.trim()) {
                positions = positions.trim().startsWith("[") ? JSON.parse(positions) : positions.split(",").map(v => v.trim());
            } else positions = [];
            if (!Array.isArray(positions) || positions.length !== images.length || positions.some(v => !["first", "last"].includes(String(v)) && !/^(?:\d+(?:\.\d+)?)$/.test(String(v)))) {
                throw new Error("Provide one keyframe position per image: first, last, or seconds, separated by commas");
            }
            return clean({ prompt, video: videos[0], seed, keyframe_images: images, keyframe_positions: positions.map(String) });
        }
        case "replicate-kling-v3-video":
        case "replicate-kling-v3-omni-video": {
            const omni = modelId === "replicate-kling-v3-omni-video";
            requirePrompt(2500); inputCounts(0, omni ? 9 : 2, 0, omni ? 1 : 0);
            const roles = p.inputImageRoles || [];
            const explicit = roles.some(Boolean);
            if (roles.length > images.length || roles.some(r => r && !["start_frame", "end_frame", ...(omni ? ["reference"] : [])].includes(r))) throw new Error("Unsupported Kling image role");
            for (const role of ["start_frame", "end_frame"]) if (roles.filter(r => r === role).length > 1) throw new Error(`Only one ${role} is supported`);
            const first = explicit ? images[roles.indexOf("start_frame")] : images[0];
            const last = explicit ? images[roles.indexOf("end_frame")] : images[1];
            const refs = explicit ? images.filter((_, i) => !["start_frame", "end_frame"].includes(roles[i])) : images.slice(2);
            if (last && !first) throw new Error("A Kling end frame requires a start frame");
            if (refs.length > (videos.length ? 4 : omni ? 7 : 0)) throw new Error("Too many Kling reference images for this input mode");
            const mode = pick(p.generationMode, ["standard", "pro", "4k"], "pro");
            if (videos.length && (mode === "4k" || p.generateAudio)) throw new Error("Kling reference video cannot use 4K mode or generated audio");
            const duration = number(p.duration, 3, 15, 5, true);
            if (p.multiPrompt) {
                const shots = JSON.parse(p.multiPrompt);
                if (!Array.isArray(shots) || !shots.length || shots.length > 6 || shots.some(s => !s?.prompt?.trim() || !Number.isInteger(s.duration) || s.duration < 1) || shots.reduce((n, s) => n + s.duration, 0) !== duration) throw new Error("Kling shots must contain 1-6 prompts with integer durations totaling the selected duration");
            }
            const referenceType = pick(p.videoReferenceType, ["none", "feature", "base"], videos.length ? "feature" : "none");
            if (omni && ((referenceType === "none" && videos.length) || (referenceType !== "none" && !videos.length))) throw new Error("Choose a video reference mode and attach one video, or select No Video Reference");
            return clean({ prompt, mode, duration: videos.length && referenceType === "base" ? undefined : duration,
                start_image: first, end_image: last, aspect_ratio: pick(p.aspectRatio, ["16:9", "9:16", "1:1"], "16:9"),
                multi_prompt: p.multiPrompt, generate_audio: p.generateAudio ?? false,
                ...(omni ? { reference_images: refs.length ? refs : undefined, reference_video: videos[0],
                    ...(videos.length ? { keep_original_sound: p.keepOriginalSound ?? true, video_reference_type: referenceType } : {}) }
                    : { negative_prompt: p.negativePrompt }) });
        }
        case "replicate-kling-v3-motion-control":
            inputCounts(1, 1, 1, 1);
            return clean({ prompt, image: images[0], video: videos[0],
                mode: pick(p.generationMode, ["std", "pro"], "pro"),
                character_orientation: pick(p.characterOrientation, ["image", "video"], "image"), keep_original_sound: p.keepOriginalSound ?? true });
        case "replicate-grok-tts":
            requirePrompt(15000); inputCounts(0, 0);
            return clean({ text: prompt, voice: pick(p.voice, ["eve", "ara", "rex", "sal", "leo"], "eve"),
                language: pick(p.language, ["auto", "en", "ar-EG", "ar-SA", "ar-AE", "bn", "zh", "fr", "de", "hi", "id", "it", "ja", "ko", "pt-BR", "pt-PT", "ru", "es-MX", "es-ES", "tr", "vi"], "auto"),
                output_format: pick(p.outputFormat, ["mp3", "wav"], "mp3"), sample_rate: pick(p.sampleRate || undefined, [8000, 16000, 22050, 24000, 44100, 48000], 24000),
                ...(p.outputFormat !== "wav" ? { bit_rate: pick(p.bitrate || undefined, [32000, 64000, 96000, 128000, 192000], 128000) } : {}), text_normalization: p.textNormalization ?? false });
        case "replicate-flux-video-upscale":
            inputCounts(0, 0, 1, 1);
            return clean({ prompt, input_video: videos[0], upscale_factor: number(p.upscaleFactor, 1.5, 3, 2),
                creativity: pick(p.creativity, [0, 1], 0), safety_tolerance: 2 });
        case "replicate-topaz-dust-and-scratch-v2":
            inputCounts(1, 1);
            return { image: images[0], output_format: imageFormat(), grain: p.grain ?? false,
                ...(p.grain ? { grain_model: pick(p.grainModel, ["silver rich", "gaussian", "grey"], "silver rich"),
                    grain_size: number(p.grainSize, 1, 5, 1, true), grain_density: number(p.grainDensity, 0, 60, 30, true),
                    grain_strength: number(p.grainStrength, 0, 60, 30, true) } : {}) };
        case "replicate-topaz-image-colorization":
            inputCounts(1, 1);
            return { image: images[0], output_format: imageFormat(), saturation: number(p.saturation, 0, 1, 0.2) };
    }
}
