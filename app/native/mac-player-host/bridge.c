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
extern napi_status napi_get_value_uint32(
    napi_env env, napi_value value, uint32_t* result);
extern napi_status napi_get_value_double(
    napi_env env, napi_value value, double* result);
extern napi_status napi_get_value_bool(
    napi_env env, napi_value value, bool* result);
extern napi_status napi_get_buffer_info(
    napi_env env, napi_value value, void** data, size_t* length);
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

// Objective-C entry points (PlayerHostWindow.m).
typedef void (*LumexPlayerHostEventCallback)(const char* event_json);
extern bool lumex_player_host_init(LumexPlayerHostEventCallback cb);
extern void lumex_player_host_open_window(const char* options_json);
extern void lumex_player_host_close_window(void);
extern void lumex_player_host_attach_surface(uint32_t context_id, double width, double height, double scale);
extern void lumex_player_host_detach_surface(void);
extern void lumex_player_host_focus_window(void);
extern void lumex_player_host_set_fullscreen(bool fullscreen);
extern char* lumex_player_host_get_window_state(void);
extern void lumex_player_host_update_status(const char* status_json);
extern void lumex_player_host_update_stats(const char* stats_json);
extern void lumex_player_host_set_track_names(const char* names_json);
extern void lumex_player_host_set_skip_prompt(const char* kind, const char* label);
extern void lumex_player_host_set_up_next(const char* payload_json);
extern void lumex_player_host_set_up_next_poster(const char* item_id, const uint8_t* bytes, size_t length);
extern void lumex_player_host_set_remote_quality(bool enabled, const char* quality);
extern void lumex_player_host_set_remote_connection(const char* state_json);
extern void lumex_player_host_destroy(void);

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

static void on_host_event(const char* event_json) {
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

static napi_value return_undef(napi_env env) {
    napi_value undef = NULL;
    (void)napi_get_undefined(env, &undef);
    return undef;
}

static napi_value js_init(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        napi_throw_error(env, "EINVAL", "init(onEvent) requires 1 argument");
        return NULL;
    }

    release_tsfn();

    napi_value resource_name = NULL;
    napi_status st = napi_create_string_utf8(env, "lumex-mac-player-host", NAPI_AUTO_LENGTH, &resource_name);
    if (st == napi_ok) {
        st = napi_create_threadsafe_function(
            env, argv[0], NULL, resource_name, 0, 1,
            NULL, NULL, NULL, call_js_event, &g_event_tsfn);
    }
    if (st != napi_ok) {
        napi_throw_error(env, "ERR_TSFN", "Failed to create event callback bridge");
        return NULL;
    }
    (void)napi_unref_threadsafe_function(env, g_event_tsfn);

    bool ok = lumex_player_host_init(on_host_event);
    if (!ok) {
        release_tsfn();
    }

    napi_value out = NULL;
    (void)napi_get_boolean(env, ok, &out);
    return out;
}

static napi_value js_open_window(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return return_undef(env);
    }
    char* json = read_utf8_arg(env, argv[0]);
    if (json) {
        lumex_player_host_open_window(json);
        free(json);
    }
    return return_undef(env);
}

static napi_value js_close_window(napi_env env, napi_callback_info info) {
    (void)info;
    lumex_player_host_close_window();
    return return_undef(env);
}

static napi_value js_attach_surface(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value argv[4] = {NULL, NULL, NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 4) {
        return return_undef(env);
    }
    uint32_t context_id = 0;
    double width = 0, height = 0, scale = 1;
    if (napi_get_value_uint32(env, argv[0], &context_id) == napi_ok &&
        napi_get_value_double(env, argv[1], &width) == napi_ok &&
        napi_get_value_double(env, argv[2], &height) == napi_ok &&
        napi_get_value_double(env, argv[3], &scale) == napi_ok) {
        lumex_player_host_attach_surface(context_id, width, height, scale);
    }
    return return_undef(env);
}

static napi_value js_detach_surface(napi_env env, napi_callback_info info) {
    (void)info;
    lumex_player_host_detach_surface();
    return return_undef(env);
}

static napi_value js_focus_window(napi_env env, napi_callback_info info) {
    (void)info;
    lumex_player_host_focus_window();
    return return_undef(env);
}

static napi_value js_set_fullscreen(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    bool fullscreen = false;
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc >= 1 &&
        napi_get_value_bool(env, argv[0], &fullscreen) == napi_ok) {
        lumex_player_host_set_fullscreen(fullscreen);
    }
    return return_undef(env);
}

static napi_value js_get_window_state(napi_env env, napi_callback_info info) {
    (void)info;
    char* json = lumex_player_host_get_window_state();
    if (!json) return return_undef(env);
    napi_value out = NULL;
    (void)napi_create_string_utf8(env, json, NAPI_AUTO_LENGTH, &out);
    free(json);
    return out;
}

static napi_value js_update_status(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc >= 1) {
        char* json = read_utf8_arg(env, argv[0]);
        if (json) {
            lumex_player_host_update_status(json);
            free(json);
        }
    }
    return return_undef(env);
}

static napi_value js_update_stats(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc >= 1) {
        char* json = read_utf8_arg(env, argv[0]);
        if (json) {
            lumex_player_host_update_stats(json);
            free(json);
        }
    }
    return return_undef(env);
}

static napi_value js_set_track_names(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc >= 1) {
        char* json = read_utf8_arg(env, argv[0]);
        if (json) {
            lumex_player_host_set_track_names(json);
            free(json);
        }
    }
    return return_undef(env);
}

static napi_value js_set_skip_prompt(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc >= 2) {
        char* kind = read_utf8_arg(env, argv[0]);
        char* label = read_utf8_arg(env, argv[1]);
        if (kind && label) {
            lumex_player_host_set_skip_prompt(kind, label);
        }
        free(kind);
        free(label);
    }
    return return_undef(env);
}

static napi_value js_set_up_next(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc >= 1) {
        char* json = read_utf8_arg(env, argv[0]);
        if (json) {
            lumex_player_host_set_up_next(json);
            free(json);
        }
    }
    return return_undef(env);
}

static napi_value js_set_up_next_poster(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {NULL, NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc >= 2) {
        char* item_id = read_utf8_arg(env, argv[0]);
        void* bytes = NULL;
        size_t len = 0;
        if (item_id && napi_get_buffer_info(env, argv[1], &bytes, &len) == napi_ok && bytes && len > 0) {
            lumex_player_host_set_up_next_poster(item_id, (const uint8_t*)bytes, len);
        }
        free(item_id);
    }
    return return_undef(env);
}

static napi_value js_set_remote_quality(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {NULL, NULL};
    bool enabled = false;
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc >= 2 &&
        napi_get_value_bool(env, argv[0], &enabled) == napi_ok) {
        char* quality = read_utf8_arg(env, argv[1]);
        if (quality) {
            lumex_player_host_set_remote_quality(enabled, quality);
            free(quality);
        }
    }
    return return_undef(env);
}

static napi_value js_set_remote_connection(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {NULL};
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc >= 1) {
        char* json = read_utf8_arg(env, argv[0]);
        if (json) {
            lumex_player_host_set_remote_connection(json);
            free(json);
        }
    }
    return return_undef(env);
}

static napi_value js_destroy(napi_env env, napi_callback_info info) {
    (void)info;
    lumex_player_host_destroy();
    release_tsfn();
    return return_undef(env);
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
    export_fn(env, exports, "openWindow", js_open_window);
    export_fn(env, exports, "closeWindow", js_close_window);
    export_fn(env, exports, "attachSurface", js_attach_surface);
    export_fn(env, exports, "detachSurface", js_detach_surface);
    export_fn(env, exports, "focusWindow", js_focus_window);
    export_fn(env, exports, "setFullscreen", js_set_fullscreen);
    export_fn(env, exports, "getWindowState", js_get_window_state);
    export_fn(env, exports, "updateStatus", js_update_status);
    export_fn(env, exports, "updateStats", js_update_stats);
    export_fn(env, exports, "setTrackNames", js_set_track_names);
    export_fn(env, exports, "setSkipPrompt", js_set_skip_prompt);
    export_fn(env, exports, "setUpNext", js_set_up_next);
    export_fn(env, exports, "setUpNextPoster", js_set_up_next_poster);
    export_fn(env, exports, "setRemoteQuality", js_set_remote_quality);
    export_fn(env, exports, "setRemoteConnection", js_set_remote_connection);
    export_fn(env, exports, "destroy", js_destroy);
    return exports;
}
