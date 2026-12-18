// Pass real AVC samples to the worker in a deterministic callback order.
// Each invocation renders a single movie with one encoder, except in the plain and dying modes, which take several.
#import <VideoToolbox/VideoToolbox.h>
#include <mutex>
#include <cstdlib>
#include <cstring>

static VTCompressionOutputCallback receive;
static int sessions;
static void delayed(void *context, void *frame, OSStatus status, VTEncodeInfoFlags flags, CMSampleBufferRef sample) {
    static std::mutex gate;
    std::lock_guard<std::mutex> lock(gate);
    static id held = nil;
    static void *first;
    static size_t calls = 0;
    const char *mode = getenv("CALLBACK_TEST") ?: "swap";
    if (!strcmp(mode, "plain") || !strcmp(mode, "dying") || !frame) { // Leave the blank first picture alone.
        receive(context, frame, status, flags, sample);
        return;
    }
    if (calls++ == 0 && !status && sample) {
        held = (__bridge id)sample;
        first = frame;
        return;
    }
    if (held && !strcmp(mode, "mistimed")) {
        // Preserve both callback identities while exchanging their timestamps and pictures.
        receive(context, first, status, flags, sample);
        receive(context, frame, status, flags, (__bridge CMSampleBufferRef)held);
        held = nil;
        return;
    }
    receive(context, frame, status, flags, sample);
    if (held) {
        if (!strcmp(mode, "duplicate")) receive(context, frame, status, flags, sample);
        if (strcmp(mode, "missing")) receive(context, first, status, flags, (__bridge CMSampleBufferRef)held);
        held = nil;
    }
}

static OSStatus intercept(CFAllocatorRef allocator, int32_t width, int32_t height, CMVideoCodecType codec,
    CFDictionaryRef options, CFDictionaryRef attributes, CFAllocatorRef data, VTCompressionOutputCallback callback,
    void *context, VTCompressionSessionRef *session) {
    receive = callback;
    if (!sessions++) atexit([] { fprintf(stderr, "sessions %d\n", sessions); });
    return VTCompressionSessionCreate(allocator, width, height, codec, options, attributes, data, delayed, context, session);
}

// A session that dies once its movie is finished, as when the Mac sleeps.
static OSStatus complete(VTCompressionSessionRef session, CMTime until) {
    const OSStatus status = VTCompressionSessionCompleteFrames(session, until);
    if (!strcmp(getenv("CALLBACK_TEST") ?: "", "dying")) VTCompressionSessionInvalidate(session);
    return status;
}

#define VTCompressionSessionCreate intercept
#define VTCompressionSessionCompleteFrames complete
#include "Frames.mm"
