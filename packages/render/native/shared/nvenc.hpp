#pragma once
// NVIDIA's hardware encoder, driven directly. Pictures stay on the GPU until they are compressed,
// so nothing uncompressed crosses a pipe. One thread submits pictures, another collects packets.

#include "plan.hpp"
#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <dlfcn.h>
#endif
#include "nvidia/nvEncodeAPI.h"
#include <condition_variable>
#include <deque>
#include <exception>
#include <functional>
#include <mutex>
#include <numeric>
#include <thread>

class Nvenc {
public:
    // Called on the packet thread, in coding order. The bytes are only valid during the call.
    using Send = std::function<void(uint32_t picture, const void* data, uint32_t size)>;

    // `device` is an ID3D11Device or a CUDA context.
    Nvenc(void* device, NV_ENC_DEVICE_TYPE type) : resource(type == NV_ENC_DEVICE_TYPE_CUDA
            ? NV_ENC_INPUT_RESOURCE_TYPE_CUDADEVICEPTR : NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX) {
        NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS open{};
        open.version = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER;
        open.apiVersion = NVENCAPI_VERSION;
        open.deviceType = type;
        open.device = device;
        const auto status = api.nvEncOpenEncodeSessionEx(&open, &session);
        if (status != NV_ENC_SUCCESS) {
            // The driver can hand back a session that only accepts being closed.
            if (session) api.nvEncDestroyEncoder(session);
            // Drivers from before 2024 allow a few sessions for the whole computer, and say one of these when they are taken.
            require(status != NV_ENC_ERR_OUT_OF_MEMORY && status != NV_ENC_ERR_INCOMPATIBLE_CLIENT_KEY, "every encoder session is taken");
            checked(status, "open encoder");
        }
    }
    Nvenc(const Nvenc&) = delete;
    Nvenc& operator=(const Nvenc&) = delete;
    ~Nvenc() {
        {
            std::lock_guard<std::mutex> lock(mutex);
            closing = true;
        }
        changed.notify_all();
        if (collector.joinable()) collector.join();
        for (const auto& input : inputs) {
            if (input.mapped) api.nvEncUnmapInputResource(session, input.mapped);
            if (input.registered) api.nvEncUnregisterResource(session, input.registered);
        }
        for (const auto output : outputs) api.nvEncDestroyBitstreamBuffer(session, output);
        api.nvEncDestroyEncoder(session);
    }

    void configure(uint32_t width, uint32_t height, const EncodeSettings& settings) {
        const GUID presets[]{NV_ENC_PRESET_P1_GUID, NV_ENC_PRESET_P2_GUID, NV_ENC_PRESET_P3_GUID, NV_ENC_PRESET_P4_GUID,
                             NV_ENC_PRESET_P5_GUID, NV_ENC_PRESET_P6_GUID, NV_ENC_PRESET_P7_GUID};
        params = {};
        params.version = NV_ENC_INITIALIZE_PARAMS_VER;
        params.encodeGUID = NV_ENC_CODEC_H264_GUID;
        params.presetGUID = presets[settings.preset - 1];
        params.tuningInfo = settings.lowLatency ? NV_ENC_TUNING_INFO_LOW_LATENCY : NV_ENC_TUNING_INFO_HIGH_QUALITY;
        params.encodeWidth = params.darWidth = width;
        params.encodeHeight = params.darHeight = height;
        const uint32_t common = std::gcd(settings.scale, settings.ticks);
        params.frameRateNum = settings.scale / common;
        params.frameRateDen = settings.ticks / common;
        params.enablePTD = 1;
        NV_ENC_PRESET_CONFIG preset{};
        preset.version = NV_ENC_PRESET_CONFIG_VER;
        preset.presetCfg.version = NV_ENC_CONFIG_VER;
        checked(api.nvEncGetEncodePresetConfigEx(session, params.encodeGUID, params.presetGUID, params.tuningInfo, &preset),
                "encoder preset");
        config = preset.presetCfg;
        params.encodeConfig = &config;

        // The same choices FFmpeg makes for Scarlet's arguments, so a section made here has the
        // same quality as one made there and both can be joined into one movie.
        config.gopLength = settings.interval;
        if (!settings.reorder) config.frameIntervalP = 1;
        config.profileGUID = settings.lowLatency ? NV_ENC_H264_PROFILE_MAIN_GUID : NV_ENC_H264_PROFILE_HIGH_GUID;
        auto& rate = config.rcParams;
        rate.rateControlMode = NV_ENC_PARAMS_RC_VBR;
        rate.multiPass = NV_ENC_MULTI_PASS_DISABLED;
        rate.averageBitRate = rate.maxBitRate = rate.vbvBufferSize = 0;
        const uint32_t quality = uint32_t(std::lround(settings.quality * 256));
        rate.targetQuality = uint8_t(quality >> 8);
        rate.targetQualityLSB = uint8_t(quality & 255);
        rate.enableInitialRCQP = 1;
        rate.initialRCQP = {26, 34, 21};
        auto& h264 = config.encodeCodecConfig.h264Config;
        h264.idrPeriod = settings.interval;
        h264.sliceMode = 3;
        h264.sliceModeData = 1;
        h264.repeatSPSPPS = 1;
        h264.outputPictureTimingSEI = 1;
        h264.chromaFormatIDC = 1;
        auto& color = h264.h264VUIParameters;
        color.videoSignalTypePresentFlag = color.colourDescriptionPresentFlag = 1;
        color.videoFormat = NV_ENC_VUI_VIDEO_FORMAT_UNSPECIFIED;
        color.colourPrimaries = NV_ENC_VUI_COLOR_PRIMARIES_UNSPECIFIED;
        color.transferCharacteristics = NV_ENC_VUI_TRANSFER_CHARACTERISTIC_UNSPECIFIED;
        color.colourMatrix = NV_ENC_VUI_MATRIX_COEFFS_BT709;
        checked(api.nvEncInitializeEncoder(session, &params), "start encoder");
    }

    // How many pictures the encoder can hold before it must return a packet.
    uint32_t delay() const {
        return uint32_t(std::max(1, config.frameIntervalP)) - 1 +
               (config.rcParams.enableLookahead ? config.rcParams.lookaheadDepth : 0);
    }

    // Lend the encoder one NV12 surface to read from. `pitch` is zero for a Direct3D texture.
    void addInput(void* surface, uint32_t pitch) {
        NV_ENC_REGISTER_RESOURCE entry{};
        entry.version = NV_ENC_REGISTER_RESOURCE_VER;
        entry.resourceType = resource;
        entry.width = params.encodeWidth;
        entry.height = params.encodeHeight;
        entry.pitch = pitch;
        entry.resourceToRegister = surface;
        entry.bufferFormat = NV_ENC_BUFFER_FORMAT_NV12;
        entry.bufferUsage = NV_ENC_INPUT_IMAGE;
        checked(api.nvEncRegisterResource(session, &entry), "lend a picture to the encoder");
        inputs.push_back({entry.registeredResource, nullptr});
        NV_ENC_CREATE_BITSTREAM_BUFFER buffer{};
        buffer.version = NV_ENC_CREATE_BITSTREAM_BUFFER_VER;
        checked(api.nvEncCreateBitstreamBuffer(session, &buffer), "allocate packets");
        outputs.push_back(buffer.bitstreamBuffer);
        freeInputs.push_back(inputs.size() - 1);
        freeOutputs.push_back(buffer.bitstreamBuffer);
    }

    void begin(Send to) {
        std::lock_guard<std::mutex> lock(mutex);
        send = std::move(to);
        if (!collector.joinable()) collector = std::thread([this] { collect(); });
    }

    // The next surface to draw on. Waits until the encoder has finished with one.
    size_t acquire() {
        std::unique_lock<std::mutex> lock(mutex);
        changed.wait(lock, [this] { return failure || (!freeInputs.empty() && !freeOutputs.empty()); });
        if (failure) std::rethrow_exception(failure);
        const size_t input = freeInputs.front();
        freeInputs.pop_front();
        return input;
    }

    void encode(size_t input, uint32_t picture, bool independent) {
        NV_ENC_MAP_INPUT_RESOURCE map{};
        map.version = NV_ENC_MAP_INPUT_RESOURCE_VER;
        map.registeredResource = inputs[input].registered;
        checked(api.nvEncMapInputResource(session, &map), "hand over a picture");
        inputs[input].mapped = map.mappedResource;
        NV_ENC_PIC_PARAMS pic{};
        pic.version = NV_ENC_PIC_PARAMS_VER;
        pic.inputWidth = params.encodeWidth;
        pic.inputHeight = params.encodeHeight;
        pic.inputBuffer = map.mappedResource;
        pic.bufferFmt = map.mappedBufferFmt;
        pic.pictureStruct = NV_ENC_PIC_STRUCT_FRAME;
        pic.frameIdx = picture;
        pic.inputTimeStamp = picture;
        pic.inputDuration = 1;
        if (independent) pic.encodePicFlags = NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS;
        pic.codecPicParams.h264PicParams.sliceMode = 3;
        pic.codecPicParams.h264PicParams.sliceModeData = 1;
        {
            std::lock_guard<std::mutex> lock(mutex);
            pic.outputBitstream = freeOutputs.front();
            freeOutputs.pop_front();
            submitted.push_back(pic.outputBitstream);
            shown.push_back({picture, input});
        }
        const auto status = api.nvEncEncodePicture(session, &pic);
        // More input means a reordered picture is waiting for a later one.
        if (status == NV_ENC_ERR_NEED_MORE_INPUT) return;
        checked(status, "encode a picture");
        {
            std::lock_guard<std::mutex> lock(mutex);
            // Looking ahead, each picture in only promises the packet from a whole window earlier.
            const size_t held = config.rcParams.enableLookahead ? std::min<size_t>(submitted.size(), delay()) : 0;
            ready = std::max(ready, submitted.size() - held);
        }
        changed.notify_all();
    }

    // Return once every packet has been sent. The session can then take another movie.
    void finish() {
        NV_ENC_PIC_PARAMS end{};
        end.version = NV_ENC_PIC_PARAMS_VER;
        end.encodePicFlags = NV_ENC_PIC_FLAG_EOS;
        checked(api.nvEncEncodePicture(session, &end), "finish the movie");
        std::unique_lock<std::mutex> lock(mutex);
        ready = submitted.size();
        changed.notify_all();
        changed.wait(lock, [this] { return failure || submitted.empty(); });
        if (failure) std::rethrow_exception(failure);
    }

    // Ready for another movie, which then comes out exactly as it would from a new session. Looking
    // ahead leaves traces that the driver's reset does not clear, so that takes a new one: false.
    bool restart() {
        if (delay()) return false;
        NV_ENC_RECONFIGURE_PARAMS again{};
        again.version = NV_ENC_RECONFIGURE_PARAMS_VER;
        again.reInitEncodeParams = params;
        again.resetEncoder = again.forceIDR = 1;
        checked(api.nvEncReconfigureEncoder(session, &again), "restart encoder");
        return true;
    }

private:
    struct Library {
        NV_ENCODE_API_FUNCTION_LIST functions{};
        Library() {
#ifdef _WIN32
#ifdef _M_ARM64
            const wchar_t* library = L"nvEncodeAPIa64.dll"; // The driver keeps its ARM library beside the x64 one.
#else
            const wchar_t* library = L"nvEncodeAPI64.dll";
#endif
            const HMODULE module = LoadLibraryExW(library, nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
            auto find = [&](const char* name) { return module ? reinterpret_cast<void*>(GetProcAddress(module, name)) : nullptr; };
#else
            void* module = dlopen("libnvidia-encode.so.1", RTLD_NOW);
            auto find = [&](const char* name) { return module ? dlsym(module, name) : nullptr; };
#endif
            const auto version = reinterpret_cast<decltype(&NvEncodeAPIGetMaxSupportedVersion)>(find("NvEncodeAPIGetMaxSupportedVersion"));
            const auto create = reinterpret_cast<decltype(&NvEncodeAPICreateInstance)>(find("NvEncodeAPICreateInstance"));
            uint32_t newest = 0;
            require(version && create && version(&newest) == NV_ENC_SUCCESS &&
                    newest >= (NVENCAPI_MAJOR_VERSION << 4 | NVENCAPI_MINOR_VERSION), "no usable NVIDIA encoder");
            functions.version = NV_ENCODE_API_FUNCTION_LIST_VER;
            require(create(&functions) == NV_ENC_SUCCESS, "no usable NVIDIA encoder");
        }
    };
    static const NV_ENCODE_API_FUNCTION_LIST& library() {
        static const Library loaded;
        return loaded.functions;
    }
    struct Input { NV_ENC_REGISTERED_PTR registered; NV_ENC_INPUT_PTR mapped; };
    struct Shown { uint32_t picture; size_t input; };

    const NV_ENCODE_API_FUNCTION_LIST& api = library();
    const NV_ENC_INPUT_RESOURCE_TYPE resource;
    void* session = nullptr;
    NV_ENC_CONFIG config{};
    NV_ENC_INITIALIZE_PARAMS params{};
    std::vector<Input> inputs;
    std::vector<NV_ENC_OUTPUT_PTR> outputs;

    std::mutex mutex;
    std::condition_variable changed;
    std::deque<size_t> freeInputs;
    std::deque<NV_ENC_OUTPUT_PTR> freeOutputs, submitted;
    std::deque<Shown> shown;
    size_t ready = 0; // How many submitted buffers the encoder has promised to fill.
    std::exception_ptr failure;
    bool closing = false;
    Send send;
    std::thread collector;

    void checked(NVENCSTATUS status, const char* action) const {
        if (status == NV_ENC_SUCCESS) return;
        const char* detail = session ? api.nvEncGetLastErrorString(session) : nullptr;
        throw std::runtime_error(std::string(action) + ": NVENC error " + std::to_string(int(status)) +
                                 (detail && *detail ? std::string(" (") + detail + ")" : std::string()));
    }

    void collect() {
        std::unique_lock<std::mutex> lock(mutex);
        for (;;) {
            changed.wait(lock, [this] { return closing || ready; });
            if (closing) return;
            const NV_ENC_OUTPUT_PTR output = submitted.front();
            lock.unlock();
            std::exception_ptr error;
            uint32_t picture = 0;
            try {
                NV_ENC_LOCK_BITSTREAM packet{};
                packet.version = NV_ENC_LOCK_BITSTREAM_VER;
                packet.outputBitstream = output;
                checked(api.nvEncLockBitstream(session, &packet), "read a packet");
                picture = uint32_t(packet.outputTimeStamp);
                try { send(picture, packet.bitstreamBufferPtr, packet.bitstreamSizeInBytes); }
                catch (...) { error = std::current_exception(); }
                checked(api.nvEncUnlockBitstream(session, output), "release a packet");
            } catch (...) { if (!error) error = std::current_exception(); }
            lock.lock();
            if (error) {
                failure = error;
                changed.notify_all();
                return;
            }
            // Packets come out in coding order. Reuse the surface that this packet was made from.
            const auto used = std::find_if(shown.begin(), shown.end(), [&](const Shown& s) { return s.picture == picture; });
            if (used != shown.end()) {
                api.nvEncUnmapInputResource(session, inputs[used->input].mapped);
                inputs[used->input].mapped = nullptr;
                freeInputs.push_back(used->input);
                shown.erase(used);
            }
            submitted.pop_front();
            freeOutputs.push_back(output);
            --ready;
            changed.notify_all();
        }
    }
};
