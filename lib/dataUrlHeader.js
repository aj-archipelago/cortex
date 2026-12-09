// Read only the metadata. Image payloads can contain many megabytes of base64.
export function readDataUrlHeader(url) {
    if (typeof url !== 'string' || url.slice(0, 5).toLowerCase() !== 'data:') return null;
    const comma = url.indexOf(',');
    if (comma < 0) return null;
    const header = url.slice(5, comma);
    const semicolon = header.indexOf(';');
    const mediaType = (semicolon < 0 ? header : header.slice(0, semicolon)).toLowerCase();
    return { mediaType, base64: header.toLowerCase().endsWith(';base64'), dataStart: comma + 1 };
}
