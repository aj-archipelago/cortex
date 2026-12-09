const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
if (
    process.platform !== 'linux' ||
    !/xvfb-run\.[^/]+\/Xauthority$/.test(process.env.XAUTHORITY || '')
) {
    throw new Error(
        'Run test:desktop on the private display created by xvfb-run.',
    );
}
const profile = mkdtempSync(join(tmpdir(), 'companion-desktop-test-'));
app.setPath('userData', profile);
app.once('quit', () => rmSync(profile, { recursive: true, force: true }));
app.whenReady()
    .then(async () => {
        const { createDesktop } = await import('../src/desktop.js');
        const { createComputerSession } = await import('../src/computer.js');
        const window = new BrowserWindow({
            width: 1024,
            height: 768,
            x: 0,
            y: 0,
            frame: false,
            webPreferences: { sandbox: true },
        });
        const html = `<body style="margin:0;background:rgb(222,120,12);height:4000px">
          <input style="position:absolute;left:40px;top:40px;width:400px;height:80px">
          <script>
            window.events = [];
            for (const type of ["click","dblclick","contextmenu","mousemove","wheel"]) {
                addEventListener(type, ({clientX, buttons, deltaY, shiftKey}) => {
                    events.push({type, clientX, buttons, deltaY, shiftKey});
                });
            }
          </script></body>`;
        await window.loadURL('data:text/html,' + encodeURIComponent(html));
        window.focus();
        await window.webContents.executeJavaScript(
            'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))',
        );
        await new Promise((r) => setTimeout(r, 250));
        const desktop = createDesktop({
            authorize: async () => true,
            sharingChanged: () => {},
            checkAvailable: () => {},
        });
        const session = createComputerSession(desktop);
        let frame, bytes;
        async function step(action, rest = {}) {
            const r = await session.call(
                {
                    name: 'Computer',
                    arguments: { action, frame_id: frame, ...rest },
                },
                Date.now() + 10000,
            );
            const meta = JSON.parse(r.content[0].text);
            frame = meta.frame_id;
            bytes = Buffer.from(r.content[1].data, 'base64');
            assert.equal(bytes.readUInt16BE(), 0xffd8);
            assert.equal(meta.width, 1024);
            return meta;
        }
        await step('screenshot');
        const native = require('electron').nativeImage.createFromBuffer(bytes);
        assert.equal(native.getSize().height, 768);
        const pixel = native
            .crop({ x: 600, y: 200, width: 1, height: 1 })
            .toBitmap();
        assert.ok(
            pixel[2] > 205 && pixel[0] < 25,
            'actual orange page in captured screen',
        );
        const clipboard = require('electron').clipboard;
        clipboard.writeText('prior fixture text');
        await step('click', { x: 80, y: 80 });
        await step('type', { text: 'Concierge مرحبا' });
        assert.equal(
            await window.webContents.executeJavaScript(
                'document.querySelector("input").value',
            ),
            'Concierge مرحبا',
        );
        assert.equal(clipboard.readText(), 'prior fixture text');
        await step('keypress', { keys: ['CTRL', 'A'] });
        await step('type', { text: 'edited' });
        assert.equal(
            await window.webContents.executeJavaScript(
                'document.querySelector("input").value',
            ),
            'edited',
        );
        await step('move', { x: 350, y: 130 });
        await step('click', { x: 350, y: 130, modifiers: ['Shift'] });
        await step('double_click', { x: 240, y: 130 });
        await step('click', { x: 260, y: 130, button: 'right' });
        await step('drag', {
            path: [
                { x: 300, y: 160 },
                { x: 330, y: 176 },
                { x: 370, y: 190 },
            ],
        });
        await step('scroll', { x: 450, y: 160, scroll_y: 400 });
        await step('wait', { wait_ms: 100 });
        const log = await window.webContents.executeJavaScript('window.events');
        assert.ok(log.some((v) => v.type === 'click' && v.shiftKey === true));
        assert.ok(log.some((v) => v.type === 'dblclick'));
        assert.ok(log.some((v) => v.type === 'contextmenu'));
        assert.ok(
            log.some((v) => v.type === 'mousemove' && v.clientX === 370 && v.buttons === 1),
        );
        assert.ok(log.some((v) => v.type === 'wheel' && v.deltaY > 0));
        assert.ok(await window.webContents.executeJavaScript('scrollY>0'));
        session.stop();
        console.log(
            'PASS native capture, frame pixels, move, click, double-click, right-click, drag, scroll, Unicode text, key chord, wait',
        );
        app.exit(0);
    })
    .catch((e) => {
        console.error(e);
        app.exit(1);
    });
