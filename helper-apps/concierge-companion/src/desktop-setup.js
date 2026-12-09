import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

// The relay reuses a device only for the same authenticated owner. Keep the
// native grant bound to that device and both origins when the socket reconnects.
export function grantFor(config, stage) {
    if (!config.token || !config.deviceId || !config.conciergeUrl || !config.relayUrl)
        throw new Error('Connect this computer from Concierge first.');
    return { stage, deviceId: config.deviceId, site: config.conciergeUrl, relay: config.relayUrl };
}

export function desktopStage(config) {
    const grant = config.desktopGrant;
    if (!config.token || !grant?.deviceId || grant.deviceId !== config.deviceId ||
        grant.site !== config.conciergeUrl || grant.relay !== config.relayUrl) return 'off';
    return ['setup', 'allowed'].includes(grant.stage) ? grant.stage : 'off';
}

export function permissionStep(screenAllowed, inputAllowed) {
    if (!screenAllowed) return 'screen';
    if (!inputAllowed) return 'input';
    return 'ready';
}

// Only offer a reset after the same permission has failed across an explicit
// restart. A later permission in the wizard starts its own recovery sequence.
export function permissionRecovery(step, requested, restarted, captureFailed, installed) {
    if (!step || (step === 'ready' ? !captureFailed : requested !== step && restarted !== step))
        return null;
    return installed && restarted === step ? 'renew' : 'relaunch';
}

export function withDesktopGrant(config, grant) {
    const next = { ...config, desktopGrant: grant, servers: config.servers.filter(s => s.type !== 'computer') };
    if (desktopStage(next) === 'allowed')
        next.servers.push({ id: 'local-desktop', type: 'computer', name: 'Desktop control' });
    return next;
}

// The local grant has its own encrypted record. Stop can revoke it immediately,
// even during a pairing request, another settings write, or a locked keychain.
export function desktopGrantStore(file, keychain) {
    return {
        read() {
            try {
                return JSON.parse(keychain.decryptString(readFileSync(file)));
            } catch {
                return undefined;
            }
        },
        write(grant) {
            if (!grant) {
                rmSync(file, { force: true });
                return;
            }
            if (!keychain.isEncryptionAvailable() || keychain.getSelectedStorageBackend?.() === 'basic_text')
                throw new Error('Unlock your keychain to remember desktop access.');
            writeFileSync(file + '.tmp', keychain.encryptString(JSON.stringify(grant)), { mode: 0o600 });
            renameSync(file + '.tmp', file);
        },
    };
}
