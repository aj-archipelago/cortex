import test from 'ava';
import { normalizeTtsLanguageCode } from '../../lib/ttsLanguageCode.js';

for (const [input, expected] of [
    ['Arabic', 'ar'], [' العربية ', 'ar'], ['AR', 'ar'], ['ar-SA', 'ar'],
    ['ar_SA', 'ar'], ['English', 'en'], ['EN-us', 'en'], ['French', 'fr'],
    ['Filipino', 'fil'], ['zh-Hant-TW', 'zh'],
    ['iw', 'he'], ['ara', 'ar'], [undefined, 'en'], [null, 'en'], ['', 'en'], ['  ', 'en'],
]) {
    test(`normalizes ${JSON.stringify(input)}`, t => t.is(normalizeTtsLanguageCode(input), expected));
}
for (const input of ['Arabicc', 'ar--SA', 'ar/SA', '123', {}, 42]) {
    test(`rejects malformed language ${JSON.stringify(input)}`, t => {
        t.throws(() => normalizeTtsLanguageCode(input), { message: /language/i });
    });
}
