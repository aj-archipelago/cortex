import { untilStopped } from './untilStopped.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const point = {
    type: 'object',
    properties: { x: { type: 'integer' }, y: { type: 'integer' } },
    required: ['x', 'y'],
    additionalProperties: false,
};
const types = [
    'screenshot',
    'move',
    'click',
    'double_click',
    'drag',
    'scroll',
    'keypress',
    'type',
    'wait',
];
export const computerTool = {
    name: 'Computer',
    description:
        'Use the paired desktop for visual tasks. Start with screenshot. Each action returns a new image and frame_id. Use x and y directly in that JPEG, from its top-left, with its frame_id. Companion handles all display scaling. cursor gives the observed pointer in those same pixels when on screen. If capture fails, report the desktop error and wait for a fresh observation before clicking or typing. Use the returned cursor to verify a move. Desktop setup and pointer checks need only this tool.',
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: types },
            display_id: {
                type: 'string',
                description:
                    'For screenshot only. Defaults to primary. Available IDs appear with each image.',
            },
            frame_id: {
                type: 'string',
                description:
                    'Required for every action except screenshot. Use the most recent frame.',
            },
            x: { type: 'integer' },
            y: { type: 'integer' },
            button: {
                type: 'string',
                enum: ['left', 'right', 'middle'],
                description: 'For clicks and drags. Defaults to left.',
            },
            modifiers: {
                type: 'array',
                items: { type: 'string' },
                maxItems: 4,
                description:
                    'Optional Ctrl, Shift, Alt or Meta keys held during a pointer action.',
            },
            path: {
                type: 'array',
                items: point,
                minItems: 2,
                maxItems: 100,
                description:
                    'Drag from the first point through each following point.',
            },
            scroll_x: {
                type: 'integer',
                description: 'Horizontal pixels. Positive scrolls right.',
            },
            scroll_y: {
                type: 'integer',
                description: 'Vertical pixels. Positive scrolls down.',
            },
            keys: {
                type: 'array',
                items: { type: 'string' },
                description:
                    'A chord in order, e.g. ["CTRL","L"], ["CMD","A"] or ["ENTER"].',
            },
            text: { type: 'string', writeOnly: true, maxLength: 4096 },
            wait_ms: { type: 'integer', minimum: 1, maximum: 5000 },
        },
        required: ['action'],
        additionalProperties: false,
    },
};
const modifiers = new Map(
    Object.entries({
        ctrl: 'control',
        control: 'control',
        shift: 'shift',
        alt: 'alt',
        option: 'alt',
        cmd: 'command',
        command: 'command',
        meta: 'command',
        super: 'command',
        win: 'command',
    }),
);
const aliases = new Map(
    Object.entries({
        return: 'enter',
        esc: 'escape',
        spacebar: 'space',
        arrowup: 'up',
        arrowdown: 'down',
        arrowleft: 'left',
        arrowright: 'right',
        del: 'delete',
    }),
);
function chord(keys) {
    if (
        !Array.isArray(keys) ||
        !keys.length ||
        keys.length > 5 ||
        keys.some((k) => typeof k !== 'string')
    )
        throw new Error('Supply a key or a modifier chord.');
    const names = keys.map((k) => k.toLowerCase());
    const last = names.pop();
    const mods = names.map((k) => modifiers.get(k));
    if (mods.includes(undefined) || new Set(mods).size !== mods.length)
        throw new Error('Put distinct modifier keys before the final key.');
    const key = aliases.get(last) || modifiers.get(last) || last;
    if (
        !/^[!-~]$|^(enter|tab|space|backspace|delete|escape|up|down|left|right|home|end|pageup|pagedown|control|shift|alt|command|f([1-9]|1[0-9]|2[0-4]))$/.test(
            key,
        )
    )
        throw new Error('Unsupported key name.');
    return { key, mods };
}
function integer(value, min, max, name) {
    if (!Number.isInteger(value) || value < min || value > max)
        throw new Error('Invalid ' + name + '.');
    return value;
}
function geometry(display) {
    const {
        id,
        bounds: { x, y, width, height },
        scaleFactor,
        rotation,
    } = display;
    return JSON.stringify([id, x, y, width, height, scaleFactor, rotation]);
}

async function pointerAction({ args, pixel, input, desktop, send, signal }) {
    const { action, button = 'left', modifiers: keys = [] } = args;
    if (
        !Array.isArray(keys) ||
        keys.length > 4 ||
        keys.some((k) => typeof k !== 'string')
    )
        throw new Error('Supply up to four pointer modifiers.');
    const mods = keys.map((k) => modifiers.get(k.toLowerCase()));
    if (mods.includes(undefined) || new Set(mods).size !== mods.length)
        throw new Error('Invalid pointer modifiers.');
    if (!['left', 'right', 'middle'].includes(button))
        throw new Error('Invalid mouse button.');
    if (
        action === 'drag' &&
        (!Array.isArray(args.path) ||
            args.path.length < 2 ||
            args.path.length > 100)
    )
        throw new Error('Drag requires 2 to 100 points.');
    const [start, ...path] =
        action === 'drag' ? args.path.map(pixel) : [pixel(args)];
    const dx = integer(args.scroll_x ?? 0, -3000, 3000, 'scroll_x');
    const dy = integer(args.scroll_y ?? 0, -3000, 3000, 'scroll_y');
    const held = [];
    try {
        for (const mod of mods) {
            send(() => input.keyToggle(mod, 'down'));
            held.push(mod);
        }
        send(() => input.moveMouse(start.x, start.y));
        if (action === 'click' || action === 'double_click')
            send(() => input.clickAt(start, button, action === 'double_click'));
        if (action === 'scroll') send(() => desktop.scroll(dx, dy, start));
        if (action === 'drag') {
            let last = start;
            send(() => input.toggleAt(start, 'down', button));
            try {
                for (const pos of path) {
                    await sleep(10, undefined, { signal });
                    send(() => input.dragMouse(pos.x, pos.y, button));
                    last = pos;
                }
            } finally {
                input.toggleAt(last, 'up', button);
            }
        }
    } finally {
        for (const mod of held.reverse()) input.keyToggle(mod, 'up');
    }
}

// The relay can service several chats at once. Consume each observed frame once
// so one chat cannot send input against another chat's newer observation.
export function createComputerSession(desktop) {
    let frame;
    let busy = false;
    let shared = false;
    let session = new AbortController();
    function stop() {
        session.abort();
        session = new AbortController();
        frame = null;
        if (shared) desktop.sharingChanged(false);
        shared = false;
    }
    async function call(
        { name, arguments: args },
        deadline,
    ) {
        if (name !== computerTool.name || !types.includes(args?.action))
            throw new Error('Unknown computer action.');
        if (busy)
            throw new Error(
                'A computer action is in progress. Request a new screenshot when it finishes.',
            );
        const signal = AbortSignal.any([
            session.signal,
            AbortSignal.timeout(
                Math.max(1, Math.min(120000, deadline - Date.now())),
            ),
        ]);
        const check = () => {
            signal.throwIfAborted();
            if (Date.now() >= deadline)
                throw new Error('Computer action expired.');
            desktop.checkAvailable();
        };
        const action = args.action;
        if (
            action !== 'screenshot' &&
            (!shared || !frame || args.frame_id !== frame.id)
        )
            throw new Error('Request a new screenshot before sending input.');
        busy = true;
        let inputStarted = false;
        try {
            if (!shared) {
                if (!(await untilStopped(desktop.authorize(signal), signal)))
                    throw new Error('Desktop sharing was declined.');
                check();
                shared = true;
                desktop.sharingChanged(true);
            }
            check();
            const displays = desktop.displays();
            const display =
                action === 'screenshot' && args.display_id === undefined
                    ? desktop.primary()
                    : displays.find(
                          (d) =>
                              String(d.id) ===
                              (action === 'screenshot'
                                  ? args.display_id
                                  : frame.displayId),
                      );
            if (
                !display ||
                (action !== 'screenshot' &&
                    geometry(display) !== frame.geometry)
            )
                throw new Error(
                    'Display configuration changed. Request a new screenshot.',
                );
            const previous = frame;
            frame = null;
            function pixel(p) {
                const x = integer(p?.x, 0, previous.width - 1, 'screenshot x');
                const y = integer(p?.y, 0, previous.height - 1, 'screenshot y');
                return desktop.nativePoint(display, {
                    x:
                        display.bounds.x +
                        Math.floor(((x + 0.5) * display.bounds.width) / previous.width),
                    y:
                        display.bounds.y +
                        Math.floor(
                            ((y + 0.5) * display.bounds.height) / previous.height,
                        ),
                });
            }
            if (action === 'wait') {
                await sleep(
                    integer(args.wait_ms ?? 750, 1, 5000, 'wait_ms'),
                    undefined,
                    { signal },
                );
            } else if (action !== 'screenshot') {
                const input = desktop.input();
                const send = (fn) => {
                    check();
                    inputStarted = true;
                    fn();
                };
                if (action === 'keypress') {
                    const { key, mods } = chord(args.keys);
                    send(() => input.keyTap(key, mods));
                } else if (action === 'type') {
                    if (
                        typeof args.text !== 'string' ||
                        !args.text.length ||
                        args.text.length > 4096 ||
                        args.text.includes('\0')
                    )
                        throw new Error('Supply 1 to 4096 characters.');
                    check();
                    inputStarted = true;
                    await desktop.typeText(args.text, check, signal);
                } else {
                    await pointerAction({
                        args,
                        pixel,
                        input,
                        desktop,
                        send,
                        signal,
                    });
                }
                await sleep(120, undefined, { signal });
            }
            check();
            const { image, width, height } = await untilStopped(
                desktop.capture(display),
                signal,
            );
            check();
            const current = desktop.displays().find((d) => d.id === display.id);
            if (!current || geometry(current) !== geometry(display))
                throw new Error('Display changed during capture.');
            frame = {
                id: randomUUID(),
                displayId: String(display.id),
                geometry: geometry(display),
                width,
                height,
            };
            const metadata = {
                frame_id: frame.id,
                display_id: frame.displayId,
                width,
                height,
                displays: displays.map((d) => String(d.id)),
            };
            const cursor = desktop.cursor?.();
            if (cursor) {
                const x = Math.floor((cursor.x - display.bounds.x) * width / display.bounds.width);
                const y = Math.floor((cursor.y - display.bounds.y) * height / display.bounds.height);
                metadata.cursor = x >= 0 && x < width && y >= 0 && y < height ? { x, y } : null;
            }
            return {
                content: [
                    { type: 'text', text: JSON.stringify(metadata) },
                    {
                        type: 'image',
                        mimeType: 'image/jpeg',
                        data: image.toString('base64'),
                    },
                ],
            };
        } catch (error) {
            frame = null;
            if (inputStarted)
                throw new Error(
                    'Input may have run. Request a screenshot before retrying. ' +
                        error.message,
                );
            throw error;
        } finally {
            busy = false;
        }
    }
    return { call, stop };
}
