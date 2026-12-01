// Isolated rendering experiment: no GWatch changes and no onscreen window.
#define GL_SILENCE_DEPRECATION
#import <Cocoa/Cocoa.h>
#import <OpenGL/gl3.h>
#import <dlfcn.h>
#import <mpv/client.h>
#import <mpv/render_gl.h>

static void checked(int code, const char *operation) {
    if (code < 0) { fprintf(stderr, "%s: %s\n", operation, mpv_error_string(code)); exit(1); }
}
static void *resolveGL(void *context, const char *name) {
    return dlsym(context, name);
}
int main(int argc, const char **argv) {
    if (argc != 3 || (strcmp(argv[2], "pq") && strcmp(argv[2], "linear"))) {
        fprintf(stderr, "usage: hdr-probe fixture.mp4 pq|linear\n"); return 1;
    }
    @autoreleasepool {
        [NSApplication sharedApplication];
        NSMutableArray *screens = [NSMutableArray array];
        for (NSScreen *screen in NSScreen.screens) [screens addObject:@{
            @"name": screen.localizedName,
            @"potentialHeadroom": @(screen.maximumPotentialExtendedDynamicRangeColorComponentValue),
            @"currentHeadroom": @(screen.maximumExtendedDynamicRangeColorComponentValue),
            @"referenceHeadroom": @(screen.maximumReferenceExtendedDynamicRangeColorComponentValue)
        }];
        NSOpenGLPixelFormatAttribute attributes[] = {
            NSOpenGLPFAOpenGLProfile, NSOpenGLProfileVersion3_2Core,
            NSOpenGLPFAAccelerated, NSOpenGLPFAColorFloat, NSOpenGLPFAColorSize, 64,
            NSOpenGLPFAAlphaSize, 16, 0
        };
        NSOpenGLPixelFormat *format = [[NSOpenGLPixelFormat alloc] initWithAttributes:attributes];
        NSOpenGLContext *gl = [[NSOpenGLContext alloc] initWithFormat:format shareContext:nil];
        if (!gl) { fprintf(stderr, "No floating-point OpenGL context\n"); return 1; }
        [gl makeCurrentContext];
        GLint colorBits = 0;
        [format getValues:&colorBits forAttribute:NSOpenGLPFAColorSize forVirtualScreen:0];
        GLuint texture, fbo;
        glGenTextures(1, &texture);
        glBindTexture(GL_TEXTURE_2D, texture);
        glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA16F, 384, 96, 0, GL_RGBA, GL_FLOAT, NULL);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
        glGenFramebuffers(1, &fbo);
        glBindFramebuffer(GL_FRAMEBUFFER, fbo);
        glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, texture, 0);
        if (glCheckFramebufferStatus(GL_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE) return 1;
        glDrawBuffer(GL_COLOR_ATTACHMENT0);
        glReadBuffer(GL_COLOR_ATTACHMENT0);
        // First establish that this target really preserves values above SDR white.
        glClearColor(2.0, 3.0, 4.0, 1.0);
        glClear(GL_COLOR_BUFFER_BIT);
        float test[4];
        glReadPixels(192, 48, 1, 1, GL_RGBA, GL_FLOAT, test);
        if (fabs(test[0]-2) > 0.01 || fabs(test[2]-4) > 0.01) return 1;

        mpv_handle *mpv = mpv_create();
        if (!mpv) return 1;
        checked(mpv_set_option_string(mpv, "config", "no"), "disable config");
        checked(mpv_set_option_string(mpv, "vo", "libmpv"), "render API");
        checked(mpv_set_option_string(mpv, "audio", "no"), "disable audio");
        checked(mpv_set_option_string(mpv, "hwdec", "no"), "decode fixture");
        checked(mpv_set_option_string(mpv, "pause", "yes"), "pause on first frame");
        checked(mpv_set_option_string(mpv, "target-trc", argv[2]), "target transfer");
        checked(mpv_set_option_string(mpv, "target-prim", "bt.2020"), "target primaries");
        checked(mpv_set_option_string(mpv, "target-peak", "10000"), "preserve PQ range");
        checked(mpv_set_option_string(mpv, "tone-mapping", "clip"), "avoid tone-map compression");
        checked(mpv_set_option_string(mpv, "hdr-compute-peak", "no"), "disable dynamic peak");
        checked(mpv_set_option_string(mpv, "dither-depth", "no"), "disable dithering for measurement");
        checked(mpv_initialize(mpv), "initialize");
        mpv_request_log_messages(mpv, "warn");
        mpv_observe_property(mpv, 1, "video-params/gamma", MPV_FORMAT_STRING);
        void *framework = dlopen("/System/Library/Frameworks/OpenGL.framework/OpenGL", RTLD_NOW);
        mpv_opengl_init_params glInit = { .get_proc_address = resolveGL, .get_proc_address_ctx = framework };
        mpv_render_param init[] = {
            { MPV_RENDER_PARAM_API_TYPE, MPV_RENDER_API_TYPE_OPENGL },
            { MPV_RENDER_PARAM_OPENGL_INIT_PARAMS, &glInit }, { 0 }
        };
        mpv_render_context *renderer = NULL;
        checked(mpv_render_context_create(&renderer, mpv, init), "create renderer");
        const char *command[] = { "loadfile", argv[1], NULL };
        checked(mpv_command_async(mpv, 0, command), "load HDR fixture");
        NSString *gamma = @"unknown";
        BOOL loaded = NO, rendered = NO;
        float samples[3][4] = {0};
        NSTimeInterval deadline = NSDate.timeIntervalSinceReferenceDate + 10;
        while ((!rendered || ![gamma isEqual:@"pq"]) && NSDate.timeIntervalSinceReferenceDate < deadline) {
            for (;;) {
                mpv_event *event = mpv_wait_event(mpv, 0);
                if (event->event_id == MPV_EVENT_NONE) break;
                if (event->event_id == MPV_EVENT_FILE_LOADED) loaded = YES;
                if (event->event_id == MPV_EVENT_LOG_MESSAGE) {
                    mpv_event_log_message *log = event->data;
                    fprintf(stderr, "[%s] %s", log->prefix, log->text);
                }
                if (event->event_id == MPV_EVENT_PROPERTY_CHANGE) {
                    mpv_event_property *property = event->data;
                    if (property->format == MPV_FORMAT_STRING)
                        gamma = [NSString stringWithUTF8String:*(char **)property->data];
                }
            }
            uint64_t update = mpv_render_context_update(renderer);
            if (loaded && (update & MPV_RENDER_UPDATE_FRAME)) {
                glBindFramebuffer(GL_FRAMEBUFFER, fbo);
                mpv_opengl_fbo target = { .fbo = (int)fbo, .w = 384, .h = 96, .internal_format = GL_RGBA16F };
                int depth = 16;
                mpv_render_param params[] = {
                    { MPV_RENDER_PARAM_OPENGL_FBO, &target },
                    { MPV_RENDER_PARAM_DEPTH, &depth }, { 0 }
                };
                checked(mpv_render_context_render(renderer, params), "render HDR frame");
                glBindFramebuffer(GL_FRAMEBUFFER, fbo);
                glReadBuffer(GL_COLOR_ATTACHMENT0);
                for (int i = 0; i < 3; i++) glReadPixels(64+128*i, 48, 1, 1, GL_RGBA, GL_FLOAT, samples[i]);
                rendered = samples[0][0] > 0.01 && samples[0][0] < samples[1][0] && samples[1][0] < samples[2][0];
            }
            if (!rendered || ![gamma isEqual:@"pq"]) [NSThread sleepForTimeInterval:0.005];
        }
        GLenum error = glGetError();
        NSDictionary *report = @{
            @"screens": screens, @"pixelFormatColorBits": @(colorBits),
            @"floatTargetPreservesExtendedValues": @YES,
            @"sourceTransfer": gamma, @"targetTransfer": [NSString stringWithUTF8String:argv[2]],
            @"renderedDistinctPatches": @(rendered), @"glError": @(error),
            @"redSamples": @[@(samples[0][0]), @(samples[1][0]), @(samples[2][0])],
            @"nominalPatchNits": @[@100, @1000, @4000]
        };
        NSData *json = [NSJSONSerialization dataWithJSONObject:report options:NSJSONWritingPrettyPrinted error:nil];
        puts([[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding].UTF8String);
        mpv_render_context_free(renderer);
        mpv_terminate_destroy(mpv);
        glDeleteFramebuffers(1, &fbo);
        glDeleteTextures(1, &texture);
        return rendered && [gamma isEqual:@"pq"] && !error ? 0 : 1;
    }
}
