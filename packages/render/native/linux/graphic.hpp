#pragma once
// Graphics with a clear background, in ProRes 4444. The processor decodes them, because GPUs cannot.
// Most of a graphic stands still, so only what changed since the last picture travels to the GPU.

#include "decoder.hpp"
#include "../shared/prores.hpp"

class GraphicDecoder final : public PictureDecoder {
public:
    GraphicDecoder(Device& device, const Movie& movie, Crew& crew)
        : width(movie.codedWidth), height(movie.codedHeight), decoder(width, height, crew) {
        device.enter();
        memory = Shared(size_t(width) * 4 * height);
        checked(gpu.eventCreate(&sent, 3), "GPU signal");
    }
    GraphicDecoder(const GraphicDecoder&) = delete;
    ~GraphicDecoder() override {
        gpu.streamWait(nullptr);
        gpu.eventDestroy(sent);
    }

    void feed(uint32_t picture, Buffer& packet, Hint) override {
        if (decoder.read(packet) || !last.lease) last = upload();
        ready.emplace(picture, last);
    }
    std::optional<std::pair<uint32_t, Surface>> next() override { return std::exchange(ready, {}); }
    void drain() override {}
    void restart() override {} // Every picture stands alone, and the last one is still right.

private:
    // A picture in the GPU's memory. It is free again when only `places` knows it.
    struct Place {
        Rows rows;
        cuda::Texture texture;
        Place(uint32_t width, uint32_t height) : rows(size_t(width) * 4, height), texture(readable(rows.data, rows.pitch, 4, width, height)) {}
        ~Place() {
            cuda::driver().streamWait(nullptr); // It may still be being drawn.
            cuda::driver().textureDestroy(texture);
        }
    };

    const cuda::Driver& gpu = cuda::driver();
    const uint32_t width, height;
    ProRes decoder;
    Shared memory; // The whole picture. The decoder only writes what changed.
    cuda::Event sent = nullptr;
    bool sending = false;
    std::vector<std::shared_ptr<Place>> places;
    Surface last;
    std::optional<std::pair<uint32_t, Surface>> ready;

    std::shared_ptr<Place> place() {
        for (const auto& place : places)
            if (place.use_count() == 1) {
                std::atomic_thread_fence(std::memory_order_acquire); // After whoever used it last.
                return place;
            }
        return places.emplace_back(std::make_shared<Place>(width, height));
    }

    Surface upload() {
        if (sending) checked(gpu.eventWait(sent), "upload a graphic"); // The last changes leave from the same memory.
        sending = false;
        const size_t pitch = size_t(width) * 4;
        decoder.write(memory.data, pitch);
        const auto to = place();
        const auto& areas = decoder.changed();
        const bool all = areas.size() == 1 && areas[0].width == width && areas[0].height == height;
        if (last.lease && !all) {
            cuda::Copy copy;
            copy.from = last.data;
            copy.fromPitch = last.pitch;
            copy.to = to->rows.data;
            copy.toPitch = to->rows.pitch;
            copy.width = pitch;
            copy.height = height;
            checked(gpu.copyLater(&copy, nullptr), "copy a graphic");
        }
        for (const auto& area : areas) {
            cuda::Copy copy;
            copy.fromKind = 1;
            copy.fromHost = memory.data;
            copy.fromPitch = pitch;
            copy.to = to->rows.data;
            copy.toPitch = to->rows.pitch;
            copy.fromX = copy.toX = size_t(area.x) * 4;
            copy.fromY = copy.toY = area.y;
            copy.width = size_t(area.width) * 4;
            copy.height = area.height;
            checked(gpu.copyLater(&copy, nullptr), "upload a graphic");
        }
        checked(gpu.eventRecord(sent, nullptr), "GPU signal");
        sending = true;
        Surface result;
        result.lease = to;
        result.main = to->texture;
        result.data = to->rows.data;
        result.pitch = to->rows.pitch;
        result.width = width;
        result.height = height;
        const auto seen = decoder.visible();
        result.seen = {seen.x, seen.y, seen.width, seen.height};
        return result;
    }
};
