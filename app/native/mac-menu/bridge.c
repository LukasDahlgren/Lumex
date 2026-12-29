#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

// Minimal frozen Node-API (N-API v8) declarations so this addon compiles with
// macOS Command Line Tools alone (-undefined dynamic_lookup) and zero node-gyp/headers.
typedef struct napi_env__* napi_env;
typedef struct napi_value__* napi_value;
typedef struct napi_callback_info__* napi_callback_info;
typedef struct napi_threadsafe_function__* napi_threadsafe_function;

typedef int napi_status;
enum { napi_ok = 0 };

typedef int napi_threadsafe_function_call_mode;
enum { napi_tsfn_nonblocking = 0, napi_tsfn_blocking = 1 };

typedef int napi_threadsafe_function_release_mode;
enum { napi_tsfn_release = 0, napi_tsfn_abort = 1 };

typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);
typedef void (*napi_finalize)(napi_env env, void* finalize_data, void* finalize_hint);
typedef void (*napi_threadsafe_function_call_js)(
    napi_env env, napi_value js_callback, void* context, void* data);

#define NAPI_AUTO_LENGTH ((size_t)-1)

extern napi_status napi_create_function(
    napi_env env, const char* utf8name, size_t length,
    napi_callback cb, void* data, napi_value* result);
extern napi_status napi_set_named_property(
    napi_env env, napi_value object, const char* utf8name, napi_value value);
extern napi_status napi_get_cb_info(
    napi_env env, napi_callback_info cbinfo, size_t* argc,
    napi_value* argv, napi_value* this_arg, void** data);
extern napi_status napi_get_value_string_utf8(
    napi_env env, napi_value value, char* buf, size_t bufsize, size_t* result);
extern napi_status napi_create_string_utf8(
    napi_env env, const char* str, size_t length, napi_value* result);
extern napi_status napi_get_boolean(napi_env env, bool value, napi_value* result);
extern napi_status napi_get_undefined(napi_env env, napi_value* result);
extern napi_status napi_call_function(
    napi_env env, napi_value recv, napi_value func,
    size_t argc, const napi_value* argv, napi_value* result);
extern napi_status napi_throw_error(napi_env env, const char* code, const char* msg);
extern napi_status napi_create_threadsafe_function(
    napi_env env, napi_value func, napi_value async_resource,
    napi_value async_resource_name, size_t max_queue_size,
    size_t initial_thread_count, void* thread_finalize_data,
    napi_finalize thread_finalize_cb, void* context,
    napi_threadsafe_function_call_js call_js_cb,
    napi_threadsafe_function* result);
extern napi_status napi_call_threadsafe_function(
    napi_threadsafe_function func, void* data,
    napi_threadsafe_function_call_mode is_blocking);
extern napi_status napi_release_threadsafe_function(
    napi_threadsafe_function func, napi_threadsafe_function_release_mode mode);
extern napi_status napi_unref_threadsafe_function(
    napi_env env, napi_threadsafe_function func);

// Swift @_cdecl entry points (MenuController.swift).
typedef void (*LumexMenuEventCallback)(const char* event_json);
extern bool lumex_menu_init(const char* icon_path, const char* tooltip, LumexMenuEventCallback cb);
extern void lumex_menu_set_state(const char* state_json);
extern void lumex_menu_resolve_action(const char* request_id, const char* result_json);
extern void lumex_menu_set_tooltip(const char* tooltip);
extern void lumex_menu_open(void);
extern void lumex_menu_close(void);
extern bool lumex_menu_is_open(void);
extern void lumex_menu_destroy(void);

static napi_threadsafe_function g_event_tsfn = NULL;

static char* read_utf8_arg(napi_env env, napi_value val) {
    size_t len = 0;
    if (napi_get_value_string_utf8(env, val, NULL, 0, &len) != napi_ok) {
        return NULL;
    }
    char* buf = (char*)malloc(len + 1);
    if (!buf) return NULL;
    size_t copied = 0;
    if (napi_get_value_string_utf8(env, val, buf, len + 1, &copied) != napi_ok) {
        free(buf);
        return NULL;
    }
    buf[copied] = '\0';
    return buf;
}

static void call_js_event(napi_env env, napi_value js_cb, void* context, void* data) {
    (void)context;
    char* payload = (char*)data;
    if (!payload) return;
    if (env != NULL && js_cb != NULL) {
        napi_value undef = NULL;
        napi_value arg = NULL;
        if (napi_get_undefined(env, &undef) == napi_ok &&
            napi_create_string_utf8(env, payload, NAPI_AUTO_LENGTH, &arg) == napi_ok) {
            napi_value ignored = NULL;
            (void)napi_call_function(env, undef, js_cb, 1, &arg, &ignored);
        }
    }
    free(payload);
}

static void on_swift_event(const char* event_json) {
    if (!event_json || !g_event_tsfn) return;
    char* copy = strdup(event_json);
    if (!copy) return;
    if (napi_call_threadsafe_function(g_event_tsfn, copy, napi_tsfn_nonblocking) != napi_ok) {
        free(copy);
    }
}

static void release_tsfn(void) {
    if (g_event_tsfn) {
        napi_threadsafe_function tsfn = g_event_tsfn;
        g_event_tsfn = NULL;
        (void)napi_release_threadsafe_function(tsfn, napi_tsfn_abort);
    }
}

static napi_value js_init(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = {NULL, NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 3) {
        napi_throw_error(env, "EINVAL", "init(iconPath, tooltip, onEvent) requires 3 arguments");
        return NULL;
    }
    char* icon_path = read_utf8_arg(env, argv[0]);
    char* tooltip = read_utf8_arg(env, argv[1]);
    if (!icon_path || !tooltip) {
        free(icon_path);
        free(tooltip);
        napi_throw_error(env, "EINVAL", "iconPath and tooltip must be strings");
        return NULL;
    }

    release_tsfn();

    napi_value resource_name = NULL;
    napi_status st = napi_create_string_utf8(env, "lumex-mac-menu", NAPI_AUTO_LENGTH, &resource_name);
    if (st == napi_ok) {
        st = napi_create_threadsafe_function(
            env, argv[2], NULL, resource_name, 0, 1,
            NULL, NULL, NULL, call_js_event, &g_event_tsfn);
    }
    if (st != napi_ok) {
        free(icon_path);
        free(tooltip);
        napi_throw_error(env, "ERR_TSFN", "Failed to create event callback bridge");
        return NULL;
    }
    (void)napi_unref_threadsafe_function(env, g_event_tsfn);

    bool ok = lumex_menu_init(icon_path, tooltip, on_swift_event);
    free(icon_path);
    free(tooltip);

    if (!ok) {
        release_tsfn();
    }

    napi_value out = NULL;
    (void)napi_get_boolean(env, ok, &out);
    return out;
}

static napi_value js_set_state(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return NULL;
    }
    char* json = read_utf8_arg(env, argv[0]);
    if (json) {
        lumex_menu_set_state(json);
        free(json);
    }
    napi_value undef = NULL;
    (void)napi_get_undefined(env, &undef);
    return undef;
}

static napi_value js_resolve_action(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) {
        return NULL;
    }
    char* req_id = read_utf8_arg(env, argv[0]);
    char* res_json = read_utf8_arg(env, argv[1]);
    if (req_id && res_json) {
        lumex_menu_resolve_action(req_id, res_json);
    }
    free(req_id);
    free(res_json);
    napi_value undef = NULL;
    (void)napi_get_undefined(env, &undef);
    return undef;
}

static napi_value js_set_tooltip(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return NULL;
    }
    char* tooltip = read_utf8_arg(env, argv[0]);
    if (tooltip) {
        lumex_menu_set_tooltip(tooltip);
        free(tooltip);
    }
    napi_value undef = NULL;
    (void)napi_get_undefined(env, &undef);
    return undef;
}

static napi_value js_open(napi_env env, napi_callback_info info) {
    (void)info;
    lumex_menu_open();
    napi_value undef = NULL;
    (void)napi_get_undefined(env, &undef);
    return undef;
}

static napi_value js_close(napi_env env, napi_callback_info info) {
    (void)info;
    lumex_menu_close();
    napi_value undef = NULL;
    (void)napi_get_undefined(env, &undef);
    return undef;
}

static napi_value js_is_open(napi_env env, napi_callback_info info) {
    (void)info;
    napi_value out = NULL;
    (void)napi_get_boolean(env, lumex_menu_is_open(), &out);
    return out;
}

static napi_value js_destroy(napi_env env, napi_callback_info info) {
    (void)info;
    lumex_menu_destroy();
    release_tsfn();
    napi_value undef = NULL;
    (void)napi_get_undefined(env, &undef);
    return undef;
}

static void export_fn(napi_env env, napi_value exports, const char* name, napi_callback cb) {
    napi_value fn = NULL;
    if (napi_create_function(env, name, NAPI_AUTO_LENGTH, cb, NULL, &fn) == napi_ok) {
        (void)napi_set_named_property(env, exports, name, fn);
    }
}

__attribute__((visibility("default")))
napi_value napi_register_module_v1(napi_env env, napi_value exports) {
    export_fn(env, exports, "init", js_init);
    export_fn(env, exports, "setState", js_set_state);
    export_fn(env, exports, "resolveAction", js_resolve_action);
    export_fn(env, exports, "setTooltip", js_set_tooltip);
    export_fn(env, exports, "open", js_open);
    export_fn(env, exports, "close", js_close);
    export_fn(env, exports, "isOpen", js_is_open);
    export_fn(env, exports, "destroy", js_destroy);
    return exports;
}
