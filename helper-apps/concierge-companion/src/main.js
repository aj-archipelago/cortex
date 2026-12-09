import {
    app,
    BrowserWindow,
    ipcMain,
    Menu,
    Notification,
    globalShortcut,
    powerMonitor,
    Tray,
    nativeImage,
    safeStorage,
    systemPreferences,
    shell,
    dialog,
} from 'electron';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { startCompanion, serviceOrigin, validateServers } from './runtime.js';
import {
    inspectHandoff,
    parseHandoff,
    pairedConfiguration,
} from './pairing.js';
import { captureDisplay, createDesktop, hasScreenAccess, inputPermissionName, requestScreenAccess, resetMacPermission } from './desktop.js';
import { desktopGrantStore, desktopStage, grantFor, permissionRecovery, permissionStep, withDesktopGrant } from './desktop-setup.js';
import { startUpdates } from './updates.js';
import electronUpdater from 'electron-updater';

const directory = path.dirname(fileURLToPath(import.meta.url));
const settingsUrl = pathToFileURL(path.join(directory, 'settings.html')).href;
let window;
let tray;
let runtime;
let desktopSharing = false;
let lastPermissionRequest;
let captureError;
let showingSetupInDock = false;
let defaultSite = process.env.CONCIERGE_URL || '';
function desktopPermissionStep() {
    if (process.platform !== 'darwin') return 'ready';
    return permissionStep(hasScreenAccess(),
        systemPreferences.isTrustedAccessibilityClient(false));
}
let screenLocked = false;
const stopShortcut = 'Control+Alt+Escape';
let config = { conciergeUrl: '', servers: [] };
let status = 'unpaired';
let pairing;
let pairingTimer;
let quitting = false;
let saving = false;
let handoff;
let setupError;
let queuedLink = process.argv.find((arg) =>
    arg.startsWith('concierge-companion:'),
);
let initialized = false;
let updates;
let updateStatus = 'unavailable';
const storePath = () => path.join(app.getPath('userData'), 'connection.enc');

const grantStore = () => desktopGrantStore(path.join(app.getPath('userData'), 'desktop-access.enc'), safeStorage);

async function save() {
    if (
        !safeStorage.isEncryptionAvailable() ||
        safeStorage.getSelectedStorageBackend?.() === 'basic_text'
    ) {
        throw new Error(
            'Enable your operating system keychain to save the connection',
        );
    }
    const temp = `${storePath()}.tmp`;
    await writeFile(temp, safeStorage.encryptString(JSON.stringify(withDesktopGrant(config, undefined))), {
        mode: 0o600,
    });
    await rename(temp, storePath());
}
function publicState() {
    const stage = desktopStage(config);
    const step = stage === 'off' ? null : desktopPermissionStep();
    const shellServer = config.servers.find((s) => s.type === 'shell') || null;
    return {
        conciergeUrl: config.conciergeUrl,
        account: config.account,
        servers: config.servers.map(
            ({
                id,
                name,
                type,
                url,
                folders,
                access,
                permissionMode,
                workingDirectory,
            }) => ({
                id,
                name,
                type,
                url,
                folders,
                access,
                permissionMode,
                workingDirectory,
            }),
        ),
        desktopStage: stage,
        permissionStep: step,
        captureError,
        recoveryAction: stage === 'setup' && process.platform === 'darwin'
            ? permissionRecovery(step, lastPermissionRequest, config.desktopGrant.restartChecked, Boolean(captureError), app.isPackaged)
            : null,
        inputPermissionName: inputPermissionName(),
        isMac: process.platform === 'darwin',
        shell: {
            enabled: Boolean(shellServer),
            permissionMode: shellServer?.permissionMode || 'always_ask',
            workingDirectory: shellServer?.workingDirectory || '',
            sessionApprovalCount: runtime?.sessionApprovalCount?.() || 0,
        },
        status,
        code: pairing?.code,
        locale: app.getLocale(),
        setupError,
        updateStatus,
        handoff: handoff && {
            site: handoff.conciergeUrl,
            account: handoff.account,
            kind: handoff.kind,
            server: handoff.server && {
                name: handoff.server.name,
                url: handoff.server.url,
            },
        },
    };
}
function notify() {
    const stage = desktopStage(config);
    const needsDock = stage === 'setup' || (showingSetupInDock && stage === 'allowed' && window?.isVisible());
    if (app.dock && needsDock !== showingSetupInDock) {
        showingSetupInDock = needsDock;
        if (needsDock) app.dock.show();
        else app.dock.hide();
    }
    window?.webContents.send('companion:state', publicState());
    updateMenu();
}
function showSettings() {
    runtime?.stopComputer();
    if (window) {
        window.show();
        window.focus();
        return;
    }
    window = new BrowserWindow({
        width: 460,
        height: 650,
        minWidth: 360,
        minHeight: 500,
        title: 'Concierge Companion',
        backgroundColor: '#101827',
        webPreferences: {
            partition: 'companion-local-ui',
            preload: path.join(directory, 'preload.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
        },
    });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    window.on('close', (event) => {
        if (!quitting) {
            event.preventDefault();
            window.hide();
            notify();
        }
    });
    window.on('closed', () => {
        window = null;
    });
    window.loadURL(settingsUrl);
}
const approvalUrl = pathToFileURL(path.join(directory, 'approval.html')).href;

async function confirmLocalAction(
    { command, cwd, userMessage, icon, reason, signal },
) {
    runtime?.stopComputer();
    const isAr = app.getLocale().startsWith('ar');
    if (signal?.aborted) return 'timeout';

    return new Promise((resolve) => {
        let settled = false;
        const promptWin = new BrowserWindow({
            width: 500,
            height: reason ? 390 : 340,
            resizable: false,
            minimizable: false,
            maximizable: false,
            fullscreenable: false,
            alwaysOnTop: true,
            show: false,
            title: isAr
                ? 'مطلوب موافقة — رفيق كونسيرج'
                : 'Approval Required — Concierge Companion',
            backgroundColor: '#0f172a',
            webPreferences: {
                partition: 'companion-local-ui',
                preload: path.join(directory, 'approval-preload.cjs'),
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
            },
        });

        // Keep above browsers and full-screen spaces so prompts are never buried.
        promptWin.setAlwaysOnTop(true, 'screen-saver');
        promptWin.setVisibleOnAllWorkspaces?.(true, {
            visibleOnFullScreen: true,
        });
        promptWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        promptWin.webContents.on('will-navigate', (e) => e.preventDefault());

        let osNotification = null;
        const finish = (decision) => {
            if (settled) return;
            settled = true;
            ipcMain.removeListener('approval:decision', onDecision);
            signal?.removeEventListener('abort', onAbort);
            try {
                osNotification?.close();
            } catch {
                /* ignore */
            }
            if (!promptWin.isDestroyed()) {
                promptWin.hide();
                promptWin.close();
            }
            if (decision === 'session') {
                setTimeout(() => notify(), 0);
            }
            resolve(decision);
        };

        const onDecision = (event, decision) => {
            if (event.sender !== promptWin.webContents) return;
            finish(
                decision === 'session' || decision === 'once'
                    ? decision
                    : 'deny',
            );
        };
        const onAbort = () => finish('timeout');

        ipcMain.on('approval:decision', onDecision);
        signal?.addEventListener('abort', onAbort, { once: true });
        promptWin.on('closed', () => finish('deny'));

        promptWin.webContents.once('did-finish-load', () => {
            if (settled || promptWin.isDestroyed()) return;
            promptWin.webContents.send('approval:prompt', {
                command,
                cwd,
                userMessage,
                icon,
                reason,
                isAr,
            });
            promptWin.show();
            promptWin.moveTop?.();
            app.focus?.({ steal: true });
            promptWin.focus();
            promptWin.flashFrame?.(true);
            app.dock?.bounce?.('critical');
            try {
                if (Notification.isSupported()) {
                    osNotification = new Notification({
                        title: isAr
                            ? 'مطلوب موافقة — رفيق كونسيرج'
                            : 'Concierge Companion — Approval required',
                        body:
                            userMessage ||
                            (isAr
                                ? 'اضغط للموافقة على تشغيل أمر'
                                : 'Click to approve or deny a local command'),
                    });
                    osNotification.on('click', () => {
                        if (!promptWin.isDestroyed()) {
                            promptWin.show();
                            app.focus?.({ steal: true });
                            promptWin.focus();
                        }
                    });
                    osNotification.show();
                }
            } catch {
                /* ignore notification errors */
            }
        });

        promptWin.loadURL(approvalUrl);
    });
}
async function start() {
    await runtime?.stop();
    runtime = null;
    if (!config.token) {
        status = 'unpaired';
        notify();
        return;
    }
    runtime = startCompanion({
        relayUrl: config.relayUrl,
        token: config.token,
        servers: config.servers.filter(s => s.type !== 'computer' || desktopStage(config) === 'allowed'),
        confirmCommand: confirmLocalAction,
        desktop: createDesktop({
            authorize() {
                return desktopStage(config) === 'allowed';
            },
            checkAvailable() {
                if (desktopStage(config) !== 'allowed') throw new Error('Enable desktop control in Companion settings.');
                if (desktopPermissionStep() !== 'ready') throw new Error('Open Companion and select Finish permissions.');
                if (
                    screenLocked ||
                    handoff ||
                    saving ||
                    BrowserWindow.getAllWindows().some((w) => w.isVisible())
                )
                    throw new Error(
                        'Desktop sharing is paused while Companion settings or approvals are open.',
                    );
            },
            sharingChanged(active) {
                desktopSharing = active;
                if (active)
                    globalShortcut.register(stopShortcut, () =>
                        stopDesktopAccess(),
                    );
                else globalShortcut.unregister(stopShortcut);
                notify();
            },
        }),
        onStatus(value) {
            status = value;
            notify();
        },
    });
}
const phrase = (en, ar) => (app.getLocale().startsWith('ar') ? ar : en);
function updateMenu() {
    if (!tray) return;
    const labels = {
        connected: ['Connected', 'متصل'],
        connecting: ['Connecting…', 'جارٍ الاتصال…'],
        unpaired: ['Ready to connect', 'جاهز للاتصال'],
        pairing: ['Waiting for approval', 'بانتظار الموافقة'],
        offline: ['Reconnecting…', 'جارٍ إعادة الاتصال…'],
        paused: ['Paused', 'متوقف مؤقتاً'],
        locked: ['Unlock your keychain', 'افتح سلسلة المفاتيح'],
    };
    const statusLabel = phrase(...(labels[status] || labels.unpaired));
    const sharingLabel = phrase('Sharing desktop', 'تتم مشاركة سطح المكتب');
    tray.setToolTip(
        `Concierge Companion — ${desktopSharing ? sharingLabel : statusLabel}`,
    );
    if (process.platform === 'darwin')
        tray.setTitle(desktopSharing ? ' 🖥' : '');
    tray.setContextMenu(
        Menu.buildFromTemplate([
            { label: 'Concierge Companion', enabled: false },
            {
                label: statusLabel,
                enabled: false,
            },
            ...(desktopStage(config) === 'allowed'
                ? [
                      {
                          label: phrase(
                              'Stop desktop sharing',
                              'إيقاف مشاركة سطح المكتب',
                          ),
                          click: stopDesktopAccess,
                      },
                  ]
                : []),
            { label: phrase('Settings…', 'الإعدادات…'), click: showSettings },
            {
                label:
                    status === 'paused'
                        ? phrase('Resume', 'استئناف')
                        : phrase('Pause', 'إيقاف مؤقت'),
                click: async () => {
                    if (status === 'paused') await start();
                    else await runtime?.stop();
                },
            },
            { type: 'separator' },
            { label: phrase('Quit', 'إنهاء'), click: () => app.quit() },
        ]),
    );
}
async function request(origin, endpoint, options = {}) {
    const response = await fetch(new URL(endpoint, origin), {
        ...options,
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
    });
    if (!response.ok)
        throw new Error(
            response.status === 410
                ? 'Setup link expired. Return to Concierge and select Connect this computer again.'
                : 'Could not connect. Return to Concierge and try again.',
        );
    return { status: response.status, data: await response.json() };
}
function handle(name, fn) {
    ipcMain.handle(`companion:${name}`, async (event, ...args) => {
        if (
            event.senderFrame !== window?.webContents.mainFrame ||
            event.senderFrame.url !== settingsUrl
        )
            throw new Error('Settings window required');
        try {
            return { value: await fn(...args) };
        } catch (error) {
            return { error: error.message };
        }
    });
}
handle('state', () => publicState());
handle('test-screenshot', async () => {
    if (!window?.isFocused() || screenLocked || handoff || saving)
        throw new Error('Open Companion settings on the unlocked computer to test capture.');
    const { width, height } = await captureDisplay();
    return {
        width,
        height,
        inputPermissionName: inputPermissionName(),
        accessibility: process.platform === 'darwin'
            ? systemPreferences.isTrustedAccessibilityClient(false)
            : null,
    };
});
async function receiveLink(value) {
    let acquired = false;
    try {
        parseHandoff(value, !app.isPackaged);
        if (!initialized) {
            queuedLink = value;
            return;
        }
        showSettings();
        if (saving)
            throw new Error(
                'Please wait for the current change, then open the connection again',
            );
        saving = true;
        acquired = true;
        setupError = null;
        // Never replace an approval while the user is reviewing it.
        if (handoff)
            throw new Error('Approve or cancel the current connection first');
        handoff = await inspectHandoff(value, {
            request,
            development: !app.isPackaged,
        });
    } catch (error) {
        setupError = error.message;
    } finally {
        if (acquired) saving = false;
        if (initialized) notify();
    }
}
async function chooseFolders() {
    const result = await dialog.showOpenDialog(window, {
        title: app.getLocale().startsWith('ar')
            ? 'اختر مجلدات لمشاركتها مع كونسيرج'
            : 'Choose folders to share with Concierge',
        properties: ['openDirectory', 'multiSelections'],
        buttonLabel: app.getLocale().startsWith('ar')
            ? 'السماح بالوصول'
            : 'Allow access',
    });
    if (result.canceled || !result.filePaths.length) return null;
    return {
        id: crypto.randomUUID(),
        name: result.filePaths
            .map((p) => path.basename(p) || p)
            .join(', ')
            .slice(0, 100),
        type: 'files',
        folders: result.filePaths,
        access: 'ro',
    };
}
handle('approve', async (setupDesktop = false) => {
    if (saving || !handoff)
        throw new Error('Open the connection from Concierge again');
    saving = true;
    try {
        if (
            !safeStorage.isEncryptionAvailable() ||
            safeStorage.getSelectedStorageBackend?.() === 'basic_text'
        )
            throw new Error(
                'Enable your operating system keychain before connecting',
            );
        const current = handoff;
        const files = current.kind === 'files' ? await chooseFolders() : null;
        if (current.kind === 'files' && !files) return publicState();
        if (files) validateServers([files]);
        if ((current.server || files) && config.servers.length >= 30)
            throw new Error('Remove a connector before adding another');
        const sameSite =
            config.conciergeUrl === current.conciergeUrl &&
            config.relayUrl === current.relayUrl;
        const { data } = await request(current.relayUrl, '/v1/handoff/claim', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(sameSite && config.token
                    ? { Authorization: `Bearer ${config.token}` }
                    : {}),
            },
            body: JSON.stringify({
                ticket: current.ticket,
                site: current.conciergeUrl,
                name: hostname(),
            }),
        });
        const addition = current.server || files;
        clearTimeout(pairingTimer);
        pairing = null;
        const paired = pairedConfiguration(config, current, data, addition);
        if (!paired.desktopGrant) grantStore().write(undefined);
        config = withDesktopGrant(paired, paired.desktopGrant);
        await save();
        handoff = null;
        setupError = null;
        app.setLoginItemSettings({ openAtLogin: true, args: ['--background'] });
        await start();
        // A failed acknowledgement does not undo a saved connection. Reopening
        // from the browser safely reuses this device and issues a fresh ticket.
        await request(current.relayUrl, '/v1/handoff/complete', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${config.token}`,
            },
            body: JSON.stringify({ ticket: current.ticket }),
        }).catch(() => {});
    } finally {
        saving = false;
    }
    if (setupDesktop === true && (desktopStage(config) !== 'allowed' || desktopPermissionStep() !== 'ready')) {
        await changeDesktopAccess('setup');
        return advanceDesktopSetup(true);
    }
    return publicState();
});
handle('cancel', () => {
    if (!saving) {
        handoff = null;
        setupError = null;
    }
    return publicState();
});
handle('files', async () => {
    if (saving || !config.token)
        throw new Error('Connect this computer from Concierge first');
    saving = true;
    try {
        const server = await chooseFolders();
        if (server) {
            config.servers = validateServers([...config.servers, server]);
            await save();
            await start();
        }
        return publicState();
    } finally {
        saving = false;
    }
});
handle('open', async () => {
    const targetSite = config.conciergeUrl || defaultSite;
    if (!targetSite) throw new Error('Enter your Concierge URL first');
    await shell.openExternal(new URL('/local-computers',
        serviceOrigin(targetSite, !app.isPackaged)).href);
});
handle('pause', async () => {
    if (saving) throw new Error('Please wait for the current change');
    if (status === 'paused') await start();
    else await runtime?.stop();
    return publicState();
});
handle('update', async () => {
    if (!(await updates?.install()))
        throw new Error('Wait for the current tool to finish, then try again');
});
handle('pair', async (value) => {
    if (saving) throw new Error('Please wait for the current change');
    saving = true;
    try {
        if (
            !safeStorage.isEncryptionAvailable() ||
            safeStorage.getSelectedStorageBackend?.() === 'basic_text'
        )
            throw new Error(
                'Enable your operating system keychain before pairing',
            );
        const conciergeUrl = serviceOrigin(value, !app.isPackaged);
        const { data } = await request(conciergeUrl, '/api/companion/config');
        if (!data.enabled)
            throw new Error(
                'Your Concierge administrator has not enabled companion connections',
            );
        const relayUrl = serviceOrigin(data.relayUrl, !app.isPackaged);
        clearTimeout(pairingTimer);
        await runtime?.stop();
        runtime = null;
        const result = await request(relayUrl, '/v1/pair/start', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: hostname() }),
        });
        pairing = {
            ...result.data,
            relayUrl,
            conciergeUrl,
            expiresAt: Date.now() + 600000,
        };
        status = 'pairing';
        notify();
        await shell.openExternal(new URL('/local-computers', conciergeUrl).href);
        const current = pairing;
        async function poll() {
            if (pairing !== current) return;
            if (Date.now() >= current.expiresAt) {
                pairing = null;
                status = 'unpaired';
                notify();
                return;
            }
            try {
                const response = await request(
                    current.relayUrl,
                    '/v1/pair/status',
                    { headers: { Authorization: `Bearer ${current.token}` } },
                );
                if (response.data.paired && pairing === current) {
                    grantStore().write(undefined);
                    config = {
                        ...config,
                        desktopGrant: undefined,
                        servers: config.servers.filter(s => s.type !== 'computer'),
                        conciergeUrl: current.conciergeUrl,
                        relayUrl: current.relayUrl,
                        account: '',
                        token: current.token,
                        deviceId: current.deviceId,
                    };
                    await save();
                    pairing = null;
                    app.setLoginItemSettings({
                        openAtLogin: true,
                        args: ['--background'],
                    });
                    await start();
                    return;
                }
            } catch {
                /* Pairing remains bounded by its ten-minute expiry. */
            }
            if (pairing === current) pairingTimer = setTimeout(poll, 2000);
        }
        pairingTimer = setTimeout(poll, 2000);
        return publicState();
    } finally {
        saving = false;
    }
});
handle('add', async (server) => {
    if (!['streamable-http', 'sse'].includes(server?.type))
        throw new Error(
            'Use the folder picker or configuration import for local programs',
        );
    if (saving) throw new Error('Please wait for the current change');
    saving = true;
    try {
        const next = validateServers([...config.servers, server]);
        config.servers = next;
        await save();
        await start();
        return publicState();
    } finally {
        saving = false;
    }
});
handle('remove', async (id) => {
    if (saving) throw new Error('Please wait for the current change');
    saving = true;
    try {
        config.servers = config.servers.filter((s) => s.id !== id);
        await save();
        await start();
        return publicState();
    } finally {
        saving = false;
    }
});
handle('set-access', async (id, access) => {
    if (saving) throw new Error('Please wait for the current change');
    if (!['ro', 'rw'].includes(access))
        throw new Error('Folder access must be read-only or read-write');
    saving = true;
    try {
        const next = config.servers.map((s) =>
            s.id === id && s.type === 'files' ? { ...s, access } : s,
        );
        config.servers = validateServers(next);
        await save();
        await start();
        return publicState();
    } finally {
        saving = false;
    }
});
async function changeDesktopAccess(stage) {
    if (stage !== 'off' && (saving || handoff || !config.token))
        throw new Error('Finish the current connection change first.');
    const wasEnabled = desktopStage(config) === 'allowed';
    const grant = stage === 'off' ? undefined : grantFor(config, stage);
    const next = withDesktopGrant(config, grant);
    validateServers(next.servers);
    runtime?.stopComputer();
    if (stage === 'off') config = next;
    grantStore().write(grant);
    config = next;
    lastPermissionRequest = undefined;
    captureError = undefined;
    notify();
    if (wasEnabled !== (stage === 'allowed') && status !== 'paused' && !saving)
        await start();
}
function stopDesktopAccess() {
    changeDesktopAccess('off').catch(error => {
        setupError = error.message;
        showSettings();
        notify();
    });
}
let verifyingGrant;
async function verifyLocalCapture() {
    let timer;
    try {
        await Promise.race([captureDisplay(), new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(phrase(
                'The display did not return a screenshot. Unlock your Mac and try again.',
                'لم تُرجع الشاشة لقطة. افتح قفل جهاز Mac وحاول مجدداً.'))), 10000);
        })]);
    } finally {
        clearTimeout(timer);
    }
}
async function advanceDesktopSetup(retry = false) {
    if (desktopStage(config) !== 'setup' || saving || handoff || screenLocked || quitting || !window?.isVisible())
        return publicState();

    const step = desktopPermissionStep();
    const grant = config.desktopGrant;
    // Settings is normally frontmost when a switch changes. Follow a grant
    // while the wizard is visible, even if its renderer is in the background.
    if (!window.isFocused() && lastPermissionRequest && lastPermissionRequest !== step) {
        app.focus({ steal: true });
        window.focus();
    }
    if (step === 'ready') {
        if (verifyingGrant === grant || (!retry && lastPermissionRequest === step)) return publicState();
        verifyingGrant = grant;
        lastPermissionRequest = step;
        captureError = undefined;
        try {
            await verifyLocalCapture();
            if (config.desktopGrant === grant && !screenLocked && !handoff && window?.isVisible() && desktopPermissionStep() === step)
                await changeDesktopAccess('allowed');
            else if (config.desktopGrant === grant) lastPermissionRequest = undefined;
        } catch (error) {
            if (config.desktopGrant === grant) captureError = error.message || String(error);
        } finally {
            if (verifyingGrant === grant) verifyingGrant = undefined;
        }
    } else if (window.isFocused() && (retry || (lastPermissionRequest !== step && grant.restartChecked !== step))) {
        const firstRequest = lastPermissionRequest !== step;
        lastPermissionRequest = step;
        captureError = undefined;
        const recording = step === 'screen';
        if (firstRequest) {
            // A first request can report denied before macOS has listed the
            // app. Request from this process so the correct copy is registered.
            if (recording) requestScreenAccess();
            else systemPreferences.isTrustedAccessibilityClient(true);
            await delay(650);
        }
        if (config.desktopGrant === grant && window?.isFocused() && !screenLocked && desktopPermissionStep() === step) {
            const pane = recording ? 'Privacy_ScreenCapture' : 'Privacy_Accessibility';
            await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?' + pane);
        }
    }
    return publicState();
}
async function recheckAfterRestart(expectedStep, renew) {
    if (process.platform !== 'darwin' || desktopStage(config) !== 'setup' ||
        handoff || screenLocked || !window?.isFocused() || desktopPermissionStep() !== expectedStep)
        return publicState();
    if (saving || runtime?.isBusy()) throw new Error('Wait for the current tool to finish, then try again');
    const grant = config.desktopGrant;
    const available = permissionRecovery(expectedStep, lastPermissionRequest, grant.restartChecked, Boolean(captureError), app.isPackaged);
    if (available !== (renew ? 'renew' : 'relaunch')) return publicState();
    saving = true;
    try {
        if (renew) {
            try {
                await resetMacPermission(expectedStep === 'ready' ? 'screen' : expectedStep);
            } catch {
                throw new Error(phrase('macOS could not renew this permission. In the permission list, remove Concierge Companion with the minus button, then add the copy in Applications and reopen it.',
                    'تعذّر على Mac تجديد الإذن. أزل رفيق كونسيرج بزر الناقص في قائمة الأذونات، ثم أضف النسخة الموجودة في التطبيقات وأعد فتحها.'));
            }
        }
        if (grant !== config.desktopGrant) return publicState();
        const next = { ...grant, restartChecked: renew ? undefined : expectedStep };
        grantStore().write(next);
        config = withDesktopGrant(config, next);
        app.relaunch();
        app.quit();
    } finally {
        saving = false;
    }
    return publicState();
}
handle('desktop-setup', async (action, expectedStep) => {
    if (action === 'off') {
        await changeDesktopAccess('off');
    } else if (action === 'enable') {
        if (desktopStage(config) !== 'setup') await changeDesktopAccess('setup');
        return advanceDesktopSetup(true);
    } else if (action === 'refresh' || action === 'retry') {
        return advanceDesktopSetup(action === 'retry');
    } else if (action === 'done') {
        window?.hide();
        notify();
    } else if (action === 'relaunch' || action === 'renew') {
        return recheckAfterRestart(expectedStep, action === 'renew');
    }
    return publicState();
});
handle('set-shell', async ({ enabled, permissionMode } = {}) => {
    if (saving || !config.token)
        throw new Error('Connect this computer from Concierge first');
    saving = true;
    try {
        const others = config.servers.filter((s) => s.type !== 'shell');
        const existing = config.servers.find((s) => s.type === 'shell');
        let next = others;
        if (enabled) {
            next = [
                ...others,
                {
                    id: existing?.id || 'local-shell',
                    name: 'Local Shell',
                    type: 'shell',
                    permissionMode:
                        permissionMode ||
                        existing?.permissionMode ||
                        'always_ask',
                    workingDirectory: existing?.workingDirectory || '',
                },
            ];
        }
        config.servers = validateServers(next);
        await save();
        await start();
        return publicState();
    } finally {
        saving = false;
    }
});
handle('clear-session-approvals', () => {
    runtime?.clearSessionApprovals?.();
    return publicState();
});
handle('import', async () => {
    const result = await dialog.showOpenDialog(window, {
        title: 'Import local MCP servers',
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (result.canceled) return publicState();
    const raw = await readFile(result.filePaths[0], 'utf8');
    if (raw.length > 1024 * 1024) throw new Error('Configuration is too large');
    const servers = validateServers(JSON.parse(raw).servers);
    if (servers.some((s) => s.type === 'computer'))
        throw new Error('Enable desktop control in Companion settings.');
    const { response } = await dialog.showMessageBox(window, {
        type: 'question',
        title: 'Enable these local tools?',
        message: `Replace your local servers with ${servers.length} server(s)?`,
        detail:
            servers
                .map(
                    (s) =>
                        `${s.name}: ${s.type === 'stdio' ? [s.command, ...s.args].join(' ') : s.type === 'files' ? s.folders.join(', ') : s.url}`,
                )
                .join('\n') +
            '\n\nLocal programs run with your account permissions. Folder connectors can read and edit files in the listed folders. Only import servers you trust.',
        buttons: ['Cancel', 'Enable servers'],
        defaultId: 0,
        cancelId: 0,
    });
    if (response !== 1) return publicState();
    if (saving) throw new Error('Please wait for the current change');
    saving = true;
    try {
        config.servers = servers;
        grantStore().write(undefined);
        delete config.desktopGrant;
        await save();
        await start();
        return publicState();
    } finally {
        saving = false;
    }
});

if (!app.requestSingleInstanceLock()) app.quit();
else {
    app.on('second-instance', (_event, argv) => {
        const link = argv.find((arg) => arg.startsWith('concierge-companion:'));
        if (link) receiveLink(link);
        else if (initialized) showSettings();
    });
    app.on('open-url', (event, url) => {
        event.preventDefault();
        receiveLink(url);
    });
    app.on('activate', () => {
        // Focusing a native approval also activates the app on macOS.
        if (initialized && BrowserWindow.getAllWindows().every(w => w === window)) showSettings();
    });
    app.on('window-all-closed', () => {});
    app.on('before-quit', (event) => {
        if (quitting) return;
        event.preventDefault();
        quitting = true;
        clearTimeout(pairingTimer);
        updates?.stop();
        Promise.resolve(runtime?.stop()).finally(() => app.quit());
    });
    // Electron waits for the ESM entrypoint to finish before firing ready.
    // Awaiting whenReady at module scope would deadlock first launch.
    app.whenReady()
        .then(async () => {
            if (process.platform === 'darwin' && app.isPackaged && !app.isInApplicationsFolder() &&
                (process.execPath.startsWith('/Volumes/') || process.execPath.includes('/AppTranslocation/'))) {
                const { response } = await dialog.showMessageBox({
                    type: 'question',
                    message: phrase('Install Concierge Companion in Applications?', 'هل تريد تثبيت رفيق كونسيرج في التطبيقات؟'),
                    detail: phrase('Set up permissions on the installed app so your Mac can remember them.', 'اضبط الأذونات على النسخة المثبّتة ليحتفظ بها جهاز Mac.'),
                    buttons: [phrase('Install and open', 'تثبيت وفتح'), phrase('Quit', 'إنهاء')],
                    defaultId: 0, cancelId: 1,
                });
                if (response === 0) app.moveToApplicationsFolder();
                app.quit();
                return;
            }
            app.dock?.hide();
            if (app.isPackaged)
                app.setAsDefaultProtocolClient('concierge-companion');
            try {
                config = JSON.parse(
                    safeStorage.decryptString(await readFile(storePath())),
                );
                config = withDesktopGrant(config, grantStore().read());
                validateServers(config.servers);
            } catch (error) {
                config = { conciergeUrl: '', servers: [] };
                if (error.code !== 'ENOENT') status = 'locked';
            }
            const isMac = process.platform === 'darwin';
            const icon = nativeImage
                .createFromPath(
                    path.join(directory, isMac ? 'tray.png' : 'icon.png'),
                )
                .resize({ width: 20, height: 20 });
            icon.setTemplateImage(isMac);
            tray = new Tray(icon);
            tray.on('click', showSettings);
            updateMenu();
            const metadata = JSON.parse(
                await readFile(path.join(directory, '../package.json'), 'utf8'),
            );
            if (metadata.companionSite) defaultSite = serviceOrigin(metadata.companionSite);
            updates = startUpdates({
                updater: electronUpdater.autoUpdater,
                enabled: app.isPackaged && metadata.companionUpdates === true,
                isBusy: () => saving || Boolean(runtime?.isBusy()),
                beforeInstall: async () => {
                    saving = true;
                    await runtime?.stop();
                },
                onStatus: (value) => {
                    updateStatus = value;
                    if (value === 'error') saving = false;
                    notify();
                },
            });
            const lockDesktop = () => {
                screenLocked = true;
                runtime?.stopComputer();
            };
            powerMonitor.on('lock-screen', lockDesktop);
            powerMonitor.on('unlock-screen', () => {
                screenLocked = false;
            });
            powerMonitor.on('suspend', () => runtime?.stopComputer());
            if (status !== 'locked') await start();
            initialized = true;
            if (queuedLink) {
                const link = queuedLink;
                queuedLink = null;
                await receiveLink(link);
            } else if (!config.token || desktopStage(config) === 'setup' || !process.argv.includes('--background'))
                showSettings();
        })
        .catch(() => {
            dialog.showErrorBox(
                'Concierge Companion',
                'Could not start the companion. Please reopen the app.',
            );
            app.quit();
        });
}
