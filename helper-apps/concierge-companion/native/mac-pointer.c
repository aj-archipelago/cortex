// Quartz uses signed global display points. Bind every event, including button-up,
// to the frame's point rather than sampling the cursor between native calls.
#include <ApplicationServices/ApplicationServices.h>
#include <node_api.h>
#include <math.h>

static napi_value post(napi_env env, napi_callback_info info) {
    napi_value args[7];
    size_t count = 7;
    int32_t kind, button, clicks, dx, dy;
    double x, y;
    napi_get_cb_info(env, info, &count, args, NULL, NULL);
    if (count != 7 || napi_get_value_int32(env, args[0], &kind) != napi_ok ||
        napi_get_value_double(env, args[1], &x) != napi_ok ||
        napi_get_value_double(env, args[2], &y) != napi_ok ||
        napi_get_value_int32(env, args[3], &button) != napi_ok ||
        napi_get_value_int32(env, args[4], &clicks) != napi_ok ||
        napi_get_value_int32(env, args[5], &dx) != napi_ok ||
        napi_get_value_int32(env, args[6], &dy) != napi_ok ||
        !isfinite(x) || !isfinite(y) || kind < 0 || kind > 4 ||
        button < 0 || button > 2 || clicks < 0 || clicks > 2) {
        napi_throw_type_error(env, NULL, "Invalid pointer event");
        return NULL;
    }
    const CGEventType down[] = {kCGEventLeftMouseDown, kCGEventRightMouseDown, kCGEventOtherMouseDown};
    const CGEventType up[] = {kCGEventLeftMouseUp, kCGEventRightMouseUp, kCGEventOtherMouseUp};
    const CGEventType drag[] = {kCGEventLeftMouseDragged, kCGEventRightMouseDragged, kCGEventOtherMouseDragged};
    const CGEventType types[] = {kCGEventMouseMoved, down[button], up[button], drag[button]};
    const CGPoint point = CGPointMake(x, y);
    CGEventRef event;
    if (kind == 4) {
        event = CGEventCreateScrollWheelEvent(NULL, kCGScrollEventUnitPixel, 2, -dy, -dx);
        if (event) CGEventSetLocation(event, point);
    } else {
        event = CGEventCreateMouseEvent(NULL, types[kind], point, (CGMouseButton)button);
        if (event && clicks) CGEventSetIntegerValueField(event, kCGMouseEventClickState, clicks);
    }
    if (!event) {
        napi_throw_error(env, NULL, "macOS could not create the pointer event");
        return NULL;
    }
    CGEventPost(kCGHIDEventTap, event);
    CFRelease(event);
    return NULL;
}
static napi_value screen_allowed(napi_env env, napi_callback_info info) {
    napi_value allowed;
    napi_get_boolean(env, CGPreflightScreenCaptureAccess(), &allowed);
    return allowed;
}
static napi_value bundle_id(napi_env env, napi_callback_info info) {
    CFBundleRef bundle = CFBundleGetMainBundle();
    CFStringRef id = bundle ? CFBundleGetIdentifier(bundle) : NULL;
    char name[256];
    if (!id || !CFStringGetCString(id, name, sizeof(name), kCFStringEncodingUTF8)) {
        napi_throw_error(env, NULL, "Could not identify the installed app");
        return NULL;
    }
    napi_value result;
    napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &result);
    return result;
}
static napi_value request_screen(napi_env env, napi_callback_info info) {
    napi_value allowed;
    napi_get_boolean(env, CGRequestScreenCaptureAccess(), &allowed);
    return allowed;
}
static napi_value init(napi_env env, napi_value exports) {
    napi_property_descriptor api[] = {
        {"postPointer", NULL, post, NULL, NULL, NULL, napi_default, NULL},
        {"hasScreenAccess", NULL, screen_allowed, NULL, NULL, NULL, napi_default, NULL},
        {"bundleIdentifier", NULL, bundle_id, NULL, NULL, NULL, napi_default, NULL},
        {"requestScreenAccess", NULL, request_screen, NULL, NULL, NULL, napi_default, NULL},
    };
    napi_define_properties(env, exports, sizeof(api) / sizeof(api[0]), api);
    return exports;
}
NAPI_MODULE(macos_input, init)
