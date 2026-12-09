// Normalize user-facing language names at the provider boundary. Replicate's
// ElevenLabs API accepts language codes, not the display names users type.
const codes = (`aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs
ca ce ch co cr cs cu cv cy da de dv dz ee el en eo es et eu fa ff fi fj fo fr fy
ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv
ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi
mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps
pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te
tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu
fil`).split(/\s+/);

let languageNames;
function names() {
    if (!languageNames) {
        languageNames = new Map();
        for (const locale of ["en", "ar"]) {
            const display = new Intl.DisplayNames([locale], {
                type: "language",
                fallback: "none",
            });
            for (const code of codes) {
                const name = display.of(code);
                if (name) languageNames.set(name.toLowerCase(), code);
            }
        }
    }
    return languageNames;
}

export function normalizeTtsLanguageCode(value) {
    if (value == null || value === "") return "en";
    if (typeof value !== "string") {
        throw new Error("Language must be a code such as ar or en, or a language name.");
    }
    const input = value.trim();
    if (!input) return "en";
    const named = names().get(input.toLowerCase());
    if (named) return named;
    const locale = input.replaceAll("_", "-");
    if (/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(locale)) {
        try {
            return new Intl.Locale(locale).language;
        } catch { /* Report invalid locale syntax below. */ }
    }
    throw new Error("Unrecognized language. Use a code such as ar or en, or an English or Arabic language name.");
}
