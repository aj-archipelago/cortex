// ACI endpoints must address the remote container, never the local Cortex host.
export function isUsableACIWorkspaceUrl(value) {
    try {
        const url = new URL(value);
        const host = url.hostname.toLowerCase();
        return ['http:', 'https:'].includes(url.protocol)
            && !url.username && !url.password
            && host !== 'localhost' && !host.endsWith('.localhost')
            && host !== '[::]' && host !== '[::1]'
            && host !== '[::ffff:0:0]' && !/^\[::ffff:7f[0-9a-f]{2}:/.test(host)
            && !/^(0|127)\./.test(host);
    } catch {
        return false;
    }
}
