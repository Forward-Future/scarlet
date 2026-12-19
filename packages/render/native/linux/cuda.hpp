#pragma once
// NVIDIA's compute driver, found when the worker starts. Nothing is linked and no toolkit is
// needed, so one file starts on every Linux computer and only says no where the driver is missing.

#include "../shared/plan.hpp"
#include <cstdlib>
#include <dlfcn.h>
#include <type_traits>
#include <utility>

namespace cuda {

using Pointer = unsigned long long; // Memory on the GPU.
using Texture = unsigned long long;
using Context = struct ContextHandle*;
using Module = struct ModuleHandle*;
using Function = struct FunctionHandle*;
using Event = struct EventHandle*;
using Stream = struct StreamHandle*;

// Laid out as the driver expects.
struct Copy {
    size_t fromX = 0, fromY = 0;
    unsigned fromKind = 2; // 1 is this computer's memory, 2 is the GPU's.
    const void* fromHost = nullptr;
    Pointer from = 0;
    void* fromArray = nullptr;
    size_t fromPitch = 0;
    size_t toX = 0, toY = 0;
    unsigned toKind = 2;
    void* toHost = nullptr;
    Pointer to = 0;
    void* toArray = nullptr;
    size_t toPitch = 0;
    size_t width = 0, height = 0; // The width is in bytes.
};
static_assert(sizeof(Copy) == 128, "unexpected layout");
struct ImageSource {
    int kind = 3; // Rows in the GPU's memory.
    Pointer data = 0;
    int format = 1; // Unsigned bytes, or 2 for 16 bits each.
    unsigned channels = 1;
    size_t width = 0, height = 0, pitch = 0;
    int unused[22]{};
    unsigned flags = 0;
};
static_assert(sizeof(ImageSource) == 144, "unexpected layout");
struct ImageReading {
    int edge[3]{1, 1, 1}; // Repeat the last pixel.
    int filter = 1;       // Linear.
    unsigned flags = 0;   // Positions in pixels, and values from 0 to 1.
    unsigned anisotropy = 0;
    int levelFilter = 0;
    float bias = 0, lowest = 0, highest = 0, borderColor[4]{};
    int unused[12]{};
};
static_assert(sizeof(ImageReading) == 104, "unexpected layout");

struct Driver {
    int (*init)(unsigned);
    int (*errorName)(int, const char**);
    int (*deviceGet)(int*, int);
    int (*deviceAttribute)(int*, int, int);
    int (*deviceMemory)(size_t*, int);
    int (*contextFlags)(int, unsigned);
    int (*contextRetain)(Context*, int);
    int (*contextRelease)(int);
    int (*contextSet)(Context);
    int (*moduleLoad)(Module*, const void*);
    int (*moduleUnload)(Module);
    int (*moduleFunction)(Function*, Module, const char*);
    int (*launch)(Function, unsigned, unsigned, unsigned, unsigned, unsigned, unsigned, unsigned, Stream, void**, void**);
    int (*allocate)(Pointer*, size_t);
    int (*allocateRows)(Pointer*, size_t*, size_t, size_t, unsigned);
    int (*release)(Pointer);
    int (*allocateHost)(void**, size_t, unsigned);
    int (*releaseHost)(void*);
    int (*copy)(const Copy*);
    int (*copyLater)(const Copy*, Stream);
    int (*fill8)(Pointer, size_t, unsigned char, size_t, size_t, Stream);
    int (*fill32)(Pointer, size_t, unsigned, size_t, size_t, Stream);
    int (*textureCreate)(Texture*, const ImageSource*, const ImageReading*, const void*);
    int (*textureDestroy)(Texture);
    int (*eventCreate)(Event*, unsigned);
    int (*eventDestroy)(Event);
    int (*eventRecord)(Event, Stream);
    int (*eventQuery)(Event);
    int (*eventWait)(Event);
    int (*streamWait)(Stream);

    Driver() {
        // All work goes through one queue. Preparing the usual eight doubles the time to open a GPU.
        setenv("CUDA_DEVICE_MAX_CONNECTIONS", "1", 0);
        void* const library = dlopen("libcuda.so.1", RTLD_NOW);
        require(library, "no NVIDIA driver");
        auto find = [&](auto& function, const char* name) {
            function = reinterpret_cast<std::remove_reference_t<decltype(function)>>(dlsym(library, name));
            require(function, "the NVIDIA driver is too old");
        };
        find(init, "cuInit");
        find(errorName, "cuGetErrorName");
        find(deviceGet, "cuDeviceGet");
        find(deviceAttribute, "cuDeviceGetAttribute");
        find(deviceMemory, "cuDeviceTotalMem_v2");
        find(contextFlags, "cuDevicePrimaryCtxSetFlags_v2");
        find(contextRetain, "cuDevicePrimaryCtxRetain");
        find(contextRelease, "cuDevicePrimaryCtxRelease_v2");
        find(contextSet, "cuCtxSetCurrent");
        find(moduleLoad, "cuModuleLoadData");
        find(moduleUnload, "cuModuleUnload");
        find(moduleFunction, "cuModuleGetFunction");
        find(launch, "cuLaunchKernel");
        find(allocate, "cuMemAlloc_v2");
        find(allocateRows, "cuMemAllocPitch_v2");
        find(release, "cuMemFree_v2");
        find(allocateHost, "cuMemHostAlloc");
        find(releaseHost, "cuMemFreeHost");
        find(copy, "cuMemcpy2D_v2");
        find(copyLater, "cuMemcpy2DAsync_v2");
        find(fill8, "cuMemsetD2D8Async");
        find(fill32, "cuMemsetD2D32Async");
        find(textureCreate, "cuTexObjectCreate");
        find(textureDestroy, "cuTexObjectDestroy");
        find(eventCreate, "cuEventCreate");
        find(eventDestroy, "cuEventDestroy_v2");
        find(eventRecord, "cuEventRecord");
        find(eventQuery, "cuEventQuery");
        find(eventWait, "cuEventSynchronize");
        find(streamWait, "cuStreamSynchronize");
    }
};
inline const Driver& driver() {
    static const Driver loaded;
    return loaded;
}

inline void checked(int status, const char* action) {
    if (!status) return;
    const char* name = nullptr;
    driver().errorName(status, &name);
    throw std::runtime_error(std::string(action) + ": " + (name ? name : "error " + std::to_string(status)));
}

} // namespace cuda

using cuda::checked;

// Kernels compiled from kernels.cu, for each generation of GPU.
extern "C" const unsigned char scarletKernels[];

// One GPU, and the kernels that draw on it. All of its work goes through the default stream, in the
// order it is asked for. A picture can therefore be handed back as soon as the work that reads it
// has been sent, and the encoder waits for the drawing by itself.
class Device {
public:
    Device() {
        const auto& api = cuda::driver();
        checked(api.init(0), "start the NVIDIA driver");
        checked(api.deviceGet(&id, 0), "find a GPU");
        size_t total = 0;
        checked(api.deviceMemory(&total, id), "GPU memory");
        memory = total;
        int shared = 0;
        checked(api.deviceAttribute(&shared, 18, id), "GPU features");
        integrated = shared;
        api.contextFlags(id, 4); // Sleep while waiting for the GPU. Fails harmlessly if already in use.
        checked(api.contextRetain(&context, id), "open the GPU");
        try {
            enter();
            checked(api.moduleLoad(&kernels, scarletKernels), "load the drawing code");
        } catch (...) {
            api.contextRelease(id);
            throw;
        }
    }
    Device(const Device&) = delete;
    ~Device() {
        enter();
        cuda::driver().streamWait(nullptr);
        cuda::driver().moduleUnload(kernels);
        cuda::driver().contextRelease(id);
    }

    // Every thread that uses the GPU has to say so first.
    void enter() const { checked(cuda::driver().contextSet(context), "use the GPU"); }

    cuda::Function kernel(const char* name) const {
        cuda::Function result = nullptr;
        checked(cuda::driver().moduleFunction(&result, kernels, name), name);
        return result;
    }

    cuda::Context context = nullptr;
    uint64_t memory = 0;
    bool integrated = false; // The GPU works in this computer's own memory.

private:
    int id = 0;
    cuda::Module kernels = nullptr;
};

// Rows of pixels in the GPU's memory.
struct Rows {
    cuda::Pointer data = 0;
    size_t pitch = 0;

    Rows() = default;
    Rows(size_t bytes, size_t height) {
        checked(cuda::driver().allocateRows(&data, &pitch, bytes, height, 16), "GPU memory");
    }
    Rows(Rows&& other) noexcept : data(other.data), pitch(other.pitch) { other.data = 0; }
    Rows& operator=(Rows&& other) noexcept {
        std::swap(data, other.data);
        std::swap(pitch, other.pitch);
        return *this;
    }
    ~Rows() { if (data) cuda::driver().release(data); }
};

// Memory of this computer that the GPU can use directly.
struct Shared {
    uint8_t* data = nullptr;

    Shared() = default;
    explicit Shared(size_t bytes) {
        void* start = nullptr;
        checked(cuda::driver().allocateHost(&start, bytes, 0), "memory");
        data = static_cast<uint8_t*>(start);
    }
    Shared(Shared&& other) noexcept : data(std::exchange(other.data, nullptr)) {}
    Shared& operator=(Shared&& other) noexcept { std::swap(data, other.data); return *this; }
    ~Shared() { if (data) cuda::driver().releaseHost(data); }
};

// Bytes, or sixteen bits each. A table's are never mixed with the ones beside them.
enum class Numbers { Bytes, Deep, Table };

// Lets a kernel read rows of numbers from 0 to 1 with filtering, at positions between pixels.
inline cuda::Texture readable(cuda::Pointer data, size_t pitch, unsigned channels, size_t width, size_t height, Numbers numbers = Numbers::Bytes) {
    cuda::ImageSource source;
    source.data = data;
    source.format = numbers == Numbers::Bytes ? 1 : 2;
    source.channels = channels;
    source.width = width;
    source.height = height;
    source.pitch = pitch;
    cuda::ImageReading reading;
    reading.filter = numbers != Numbers::Table;
    cuda::Texture result = 0;
    checked(cuda::driver().textureCreate(&result, &source, &reading, nullptr), "read a picture");
    return result;
}
