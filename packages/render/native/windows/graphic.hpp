#pragma once
// Graphics with a clear background. The processor decodes them, and only what has changed since the
// last picture travels to the GPU.

#include "decoder.hpp"
#include <list>

// Memory the processor writes and the GPU copies from. One 4K block takes 32 MB, so all graphics
// share a few.
class Uploads {
public:
    struct Block {
        ComPtr<ID3D11Texture2D> texture;
        UINT width = 0, height = 0;
        D3D11_MAPPED_SUBRESOURCE memory{};
        bool taken = false;
    };

    // A block of at least this size that the GPU is done with, ready to write.
    Block& take(Device& d, UINT width, UINT height) {
        for (unsigned waited = 0;; Sleep(1)) {
            {
                std::lock_guard<std::mutex> lock(mutex);
                size_t fitting = 0;
                for (auto& block : blocks) {
                    if (block.width < width || block.height < height) continue;
                    ++fitting;
                    if (!block.taken && open(d, block)) return block;
                }
                if (fitting < 4) {
                    Block block;
                    block.texture = d.upload(block.width = width, block.height = height, DXGI_FORMAT_R8G8B8A8_UNORM);
                    blocks.push_back(std::move(block));
                    if (open(d, blocks.back())) return blocks.back();
                }
            }
            require(++waited < 5000, "the GPU does not take any more graphics");
        }
    }
    // Written, or not needed after all.
    void close(Device& d, Block& block) { d.context->Unmap(block.texture.Get(), 0); }
    void give(Block& block) {
        std::lock_guard<std::mutex> lock(mutex);
        block.taken = false;
    }
    // While no graphic is open.
    void clear() { blocks.clear(); }

private:
    std::mutex mutex;
    std::list<Block> blocks;

    static bool open(Device& d, Block& block) {
        const HRESULT hr = d.context->Map(block.texture.Get(), 0, D3D11_MAP_WRITE, D3D11_MAP_FLAG_DO_NOT_WAIT, &block.memory);
        if (hr == DXGI_ERROR_WAS_STILL_DRAWING) return false;
        checked(hr, "graphic memory");
        return block.taken = true;
    }
};

class GraphicDecoder final : public PictureDecoder {
public:
    GraphicDecoder(Device& device, const Movie& movie, Crew& crew, Uploads& uploads)
        : d(device), uploads(uploads), width(movie.width), height(movie.height), decoder(width, height, crew) {}

    void feed(uint32_t picture, Buffer& packet, Hint) override {
        if (decoder.read(packet)) last = change();
        ready.emplace(picture, last);
    }
    std::optional<std::pair<uint32_t, Surface>> next() override { return std::exchange(ready, std::nullopt); }
    void drain() override {}
    void restart() override { ready.reset(); } // Every picture stands alone, and the last one still counts.

private:
    Device& d;
    Uploads& uploads;
    const UINT width, height;
    ProRes decoder;
    Surface last;
    std::optional<std::pair<uint32_t, Surface>> ready;
    std::vector<Surface> pool;

    // A surface that nobody holds any more. The reader limits how many there can be.
    Surface blank() {
        for (const auto& surface : pool) if (surface.lease.use_count() == 1) return surface;
        Surface surface;
        surface.lease = std::make_shared<char>();
        surface.graphic = true;
        surface.width = width;
        surface.height = height;
        surface.texture = d.texture(width, height, DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_SHADER_RESOURCE);
        surface.luma = d.view(surface.texture.Get(), 0, DXGI_FORMAT_R8G8B8A8_UNORM);
        pool.push_back(surface);
        return surface;
    }

    // The last picture may still be waiting to be drawn, so changes go into a copy of it.
    Surface change() {
        auto& block = uploads.take(d, width, height);
        try { decoder.write(static_cast<uint8_t*>(block.memory.pData), block.memory.RowPitch); }
        catch (...) {
            uploads.close(d, block);
            uploads.give(block);
            throw;
        }
        uploads.close(d, block);
        Surface next = blank();
        const auto& areas = decoder.changed();
        const bool everything = areas.size() == 1 && areas[0].width == width && areas[0].height == height;
        if (!everything) d.context->CopyResource(next.texture.Get(), last.texture.Get());
        for (const auto& a : areas) {
            const D3D11_BOX box{a.x, a.y, 0, a.x + a.width, a.y + a.height, 1};
            d.context->CopySubresourceRegion(next.texture.Get(), 0, a.x, a.y, 0, block.texture.Get(), 0, &box);
        }
        uploads.give(block);
        next.visible = decoder.visible();
        return next;
    }
};
