#pragma once
#import <AVFoundation/AVFoundation.h>
#include <cmath>

// A source time on the track's clock: its nearest tick, where FFmpeg starts too. A clock can tick once a picture, and the
// tick below a moment just before one is then the picture before it. `CMTimeMakeWithSeconds` takes the one below.
static double nearestTick(double seconds, CMTimeScale scale) { return std::round(seconds * scale) / scale; }

// Match FrameSource's anchored seek: the first PTS at or after the rounded
// source time, then a count of actual pictures, never an estimated duration.
struct SamplePosition {
    AVSampleCursor *cursor = nil;
    double anchor = 0, offset = 0;

    double time() const { return CMTimeGetSeconds(cursor.presentationTimeStamp) + offset; }

    bool locate(AVAssetTrack *track, NSDictionary *layer) {
        if (layer[@"seek"] != (__bridge id)kCFBooleanTrue || !track.canProvideSampleCursors) return false;
        // A simple leading empty edit may shift media PTS into the track timeline.
        NSArray *segments = track.segments;
        AVAssetTrackSegment *last = segments.lastObject;
        if (!(segments.count == 1 || (segments.count == 2 && [segments.firstObject isEmpty])) || last.empty) return false;
        CMTimeMapping map = last.timeMapping;
        if (!CMTIMERANGE_IS_VALID(map.source) || !CMTIMERANGE_IS_VALID(map.target) ||
            !CMTIME_IS_NUMERIC(map.source.duration) || !CMTIME_IS_NUMERIC(map.target.duration) ||
            CMTimeCompare(map.source.start, kCMTimeZero) || CMTimeCompare(map.source.duration, map.target.duration))
            return false;
        const double origin = CMTimeGetSeconds(map.target.start), rate = track.nominalFrameRate;
        const double seconds = [layer[@"time"] doubleValue];
        if (!(std::isfinite(seconds) && seconds >= 0 && rate > 0 && rate < 500 && origin >= 0 && origin <= .1))
            return false;
        AVSampleCursor *zero = [track makeSampleCursorAtFirstSampleInDecodeOrder];
        if (!zero || !CMTIME_IS_NUMERIC(zero.presentationTimeStamp)) return false;
        offset = origin - CMTimeGetSeconds(zero.presentationTimeStamp);
        if (!(fabs(offset) < 1e-7 || fabs(offset - origin) < 1e-7) ||
            !(fabs(origin - [layer[@"sourceStart"] doubleValue]) <= 1e-6)) return false;
        const double threshold = nearestTick(seconds, track.naturalTimeScale);
        cursor = [track makeSampleCursorWithPresentationTimeStamp:
            CMTimeMakeWithSeconds(threshold - offset, track.naturalTimeScale)];
        if (!cursor || (time() < threshold - 1e-7 && [cursor stepInPresentationOrderByCount:1] != 1)) return false;
        anchor = time();
        if (!(anchor >= threshold - 1e-7 && fabs(anchor - seconds) <= 1. / rate + .001)) return false;
        const int64_t step = [layer[@"step"] integerValue];
        return step >= 0 && step <= 4096 && [cursor stepInPresentationOrderByCount:step] == step;
    }
};
