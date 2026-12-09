const buttonNumber = { left: 0, right: 1, middle: 2 };
export function macPointerDriver(driver, native) {
    const post = (kind, p, button = 'left', count = 0) =>
        native.postPointer(kind, p.x, p.y, buttonNumber[button], count, 0, 0);
    return {
        ...driver,
        moveMouse: (x, y) => post(0, { x, y }),
        dragMouse: (x, y, button) => post(3, { x, y }, button),
        toggleAt: (p, state, button) => post(state === 'down' ? 1 : 2, p, button, 1),
        clickAt(p, button, twice) {
            post(1, p, button, 1);
            post(2, p, button, 1);
            if (twice) {
                post(1, p, button, 2);
                post(2, p, button, 2);
            }
        },
    };
}
