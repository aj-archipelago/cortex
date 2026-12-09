import {
    app,
    nativeImage,
    clipboard,
    desktopCapturer,
    screen,
    systemPreferences,
} from 'electron';
import { createRequire } from 'node:module';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import {
    setImmediate as yieldInput,
    setTimeout as sleep,
} from 'node:timers/promises';

import { macPointerDriver } from './mac-pointer.js';

const require = createRequire(import.meta.url);
let robot;
function macInput() {
    return require(app.isPackaged ? process.resourcesPath + '/macos-input.node' : '../native/macos-input.node');
}
export function hasScreenAccess() {
    return macInput().hasScreenAccess();
}

export async function resetMacPermission(step) {
    const service = { screen: 'ScreenCapture', input: 'Accessibility' }[step];
    if (!app.isPackaged || process.platform !== 'darwin' || !service)
        throw new Error('Reopen the installed Companion to renew this permission.');
    // Use the main bundle's own identifier and Apple's per-app reset. The next
    // grant comes from the person at the Mac in the normal macOS prompt.
    const bundle = macInput().bundleIdentifier();
    if (!/^[a-zA-Z0-9]+(?:[.-][a-zA-Z0-9]+)+$/.test(bundle)) throw new Error('Invalid app identifier.');
    await promisify(execFile)('/usr/bin/tccutil', ['reset', service, bundle], {
        cwd: app.getPath('home'), timeout: 10000,
    });
}

export function requestScreenAccess() {
    return macInput().requestScreenAccess();
}

function pointerDriver() {
    const driver = input();
    if (process.platform !== 'darwin') return {
        ...driver,
        clickAt: (_p, button, twice) => driver.mouseClick(button, twice),
        toggleAt: (_p, state, button) => driver.mouseToggle(state, button),
    };
    return macPointerDriver(driver, macInput());
}
export function inputPermissionName() {
    return process.platform === 'darwin' && parseInt(process.getSystemVersion(), 10) >= 27
        ? 'Device Control and Data Access' : 'Accessibility';
}
function input() {
    if (
        process.platform === 'darwin' &&
        !systemPreferences.isTrustedAccessibilityClient(false)
    ) {
        throw new Error(
            'Open Companion settings to allow mouse and keyboard access in ' + inputPermissionName() + '.',
        );
    }
    if (!robot) {
        robot = require('@jitsi/robotjs');
        robot.setMouseDelay(0);
        robot.setKeyboardDelay(0);
    }
    if (process.platform === 'win32') robot.updateScreenMetrics();
    return robot;
}

// XTest can type keys in the active layout. Chromium can miss characters when
// xdotool remaps a spare keycode for Unicode. Paste those strings as one edit,
// keeping clipboard contents local and restoring them after the paste.
async function pasteX11(text, check) {
    const formats = clipboard.availableFormats();
    const supported = new Set([
        'text/plain',
        'text/html',
        'text/rtf',
        'image/png',
        'UTF8_STRING',
        'TEXT',
        'STRING',
    ]);
    if (formats.some((format) => !supported.has(format))) {
        throw new Error(
            'The X11 clipboard has a format Companion cannot restore. Copy plain text before typing Unicode.',
        );
    }
    const saved = {};
    if (
        formats.some((f) =>
            ['text/plain', 'UTF8_STRING', 'TEXT', 'STRING'].includes(f),
        )
    )
        saved.text = clipboard.readText();
    if (formats.includes('text/html')) saved.html = clipboard.readHTML();
    if (formats.includes('text/rtf')) saved.rtf = clipboard.readRTF();
    if (formats.includes('image/png')) saved.image = clipboard.readImage();
    check();
    clipboard.writeText(text);
    const ownFormats = clipboard.availableFormats().sort().join('|');
    try {
        input().keyTap('v', ['control']);
        await sleep(350);
    } finally {
        if (
            clipboard.availableFormats().sort().join('|') === ownFormats &&
            clipboard.readText() === text
        ) {
            if (formats.length) clipboard.write(saved);
            else clipboard.clear();
        }
    }
}
async function typeX11(text, signal) {
    await new Promise((resolve, reject) => {
        const child = spawn(
            'xdotool',
            ['type', '--clearmodifiers', '--delay', '1', '--file', '-'],
            {
                stdio: ['pipe', 'ignore', 'ignore'],
                env: { ...process.env, LC_ALL: 'C.UTF-8' },
                signal,
            },
        );
        child.on('error', (error) =>
            reject(
                error.code === 'ENOENT'
                    ? new Error('Install xdotool for typing on X11.')
                    : error,
            ),
        );
        child.on('close', (code) =>
            code === 0
                ? resolve()
                : reject(new Error('X11 text input was interrupted.')),
        );
        child.stdin.on('error', reject);
        child.stdin.end(text);
    });
}
function captureFailure(error) {
    const detail = typeof error === 'string' ? error : error?.message || 'No display image was available.';
    if (process.platform !== 'darwin') return new Error('Screen capture failed. ' + detail);
    const status = hasScreenAccess() ? 'granted' : 'denied';
    const next = status === 'granted'
        ? 'Check that the selected display is connected and the Mac is unlocked.'
        : 'Open Companion’s desktop setup to check or renew this copy’s permission.';
    return new Error(`Screen Recording for Concierge Companion: ${status}. ${detail} ${next}`);
}

export async function captureDisplay(display = screen.getPrimaryDisplay()) {
    const { width, height } = display.bounds;
    const scale = Math.min(
        display.scaleFactor,
        1600 / Math.max(width, height),
    );
    const thumbnailSize = {
        width: Math.max(1, Math.round(width * scale)),
        height: Math.max(1, Math.round(height * scale)),
    };
    let sources;
    try {
        sources = await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize,
            fetchWindowIcons: false,
        });
    } catch (error) {
        throw captureFailure(error);
    }
    let source = sources.find(
        (s) => s.display_id === String(display.id),
    );
    if (!source && sources.length === 1 && screen.getAllDisplays().length === 1)
        source = sources[0];
    if (!source || source.thumbnail.isEmpty())
        throw captureFailure('The selected display returned no image.');
    if (process.platform === 'darwin' && !hasScreenAccess())
        throw captureFailure('macOS has not granted screen recording.');
    // Flatten the native scale representations before resizing. JPEG pixels and frame coordinates must agree on Retina.
    const raster = nativeImage.createFromBuffer(source.thumbnail.toPNG(), { scaleFactor: 1 });
    const thumbnail = raster.resize({
        ...thumbnailSize,
        quality: 'best',
    });
    const image = thumbnail.toJPEG(78);
    if (!image.length || image.length > 2800000)
        throw new Error(
            'Unable to return a screenshot within the relay size limit.',
        );
    return { image, ...thumbnail.getSize() };
}

export function createDesktop({ authorize, sharingChanged, checkAvailable }) {
    return {
        authorize,
        sharingChanged,
        checkAvailable() {
            checkAvailable();
            if (
                process.platform === 'linux' &&
                (!process.env.DISPLAY ||
                    process.env.XDG_SESSION_TYPE === 'wayland' ||
                    process.env.WAYLAND_DISPLAY)
            ) {
                throw new Error(
                    'Desktop input on Linux requires an X11 session.',
                );
            }
        },
        input: pointerDriver,
        cursor: () => screen.getCursorScreenPoint(),
        displays: () => screen.getAllDisplays(),
        primary: () => screen.getPrimaryDisplay(),
        nativePoint(display, point) {
            if (process.platform === 'win32')
                return screen.dipToScreenPoint(point);
            if (process.platform === 'linux')
                return {
                    x: Math.round(point.x * display.scaleFactor),
                    y: Math.round(point.y * display.scaleFactor),
                };
            return point; // Quartz posts pointer events in global display points.
        },
        capture: captureDisplay,
        scroll(x, y, point) {
            // Quartz accepts pixels. X11 accepts wheel ticks, Win32 accepts
            // WHEEL_DELTA units (120 per tick).
            const wheel = (value) =>
                Math.sign(value) *
                Math.max(1, Math.round(Math.abs(value) / 80));
            if (process.platform === 'darwin') macInput().postPointer(4, point.x, point.y, 0, 0, x, y);
            else {
                const unit = process.platform === 'win32' ? 120 : 1;
                input().scrollMouse(-wheel(x) * unit, -wheel(y) * unit);
            }
        },
        async typeText(text, check, signal) {
            if (process.platform === 'linux') {
                if (/[^\x00-\x7f]/u.test(text)) await pasteX11(text, check);
                else await typeX11(text, signal);
                return;
            }
            const driver = input();
            // Native desktop APIs take UTF-16 code units, including surrogate pairs.
            for (let i = 0; i < text.length; i++) {
                if (i % 16 === 0) {
                    await yieldInput();
                    check();
                }
                driver.unicodeTap(text.charCodeAt(i));
            }
        },
    };
}
