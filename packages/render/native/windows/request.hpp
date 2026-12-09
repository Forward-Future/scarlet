#pragma once

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#define _WIN32_WINNT 0x0A00
#include "layer.hpp"
#include <windows.h>
#include <roapi.h>
#include <windows.data.json.h>
#include <wrl/client.h>
#include <wrl/wrappers/corewrappers.h>
#include <algorithm>
#include <array>
#include <optional>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <stdexcept>
#include <string>
#include <vector>

using Microsoft::WRL::ComPtr;
using Microsoft::WRL::Wrappers::HString;
using Microsoft::WRL::Wrappers::HStringReference;
namespace Json = ABI::Windows::Data::Json;

inline void require(bool valid, const char* reason) {
    if (!valid) throw std::runtime_error(reason);
}

inline void checked(HRESULT hr, const char* operation) {
    if (SUCCEEDED(hr)) return;
    char code[16];
    std::snprintf(code, sizeof(code), "%08lx", static_cast<unsigned long>(hr));
    throw std::runtime_error(std::string(operation) + " HRESULT " + code);
}

inline double number(Json::IJsonObject* obj, const wchar_t* key) {
    double n;
    checked(obj->GetNamedNumber(HStringReference(key).Get(), &n), "number");
    require(std::isfinite(n) && std::abs(n) <= 1e8, "invalid number");
    return n;
}

inline std::wstring stringValue(Json::IJsonObject* obj, const wchar_t* key) {
    HString str;
    checked(obj->GetNamedString(HStringReference(key).Get(), str.GetAddressOf()), "string");
    return {str.GetRawBuffer(nullptr), str.Length()};
}

inline UINT count(const ComPtr<Json::IJsonArray>& array) {
    ComPtr<ABI::Windows::Foundation::Collections::IVector<Json::IJsonValue*>> items;
    checked(array.As(&items), "array");
    UINT n;
    checked(items->get_Size(&n), "array length");
    return n;
}

inline double optionalNumber(Json::IJsonObject* obj, const wchar_t* key) {
    ComPtr<Json::IJsonValue> value;
    if (FAILED(obj->GetNamedValue(HStringReference(key).Get(), &value))) return 0;
    return number(obj, key);
}

template<size_t N>
inline bool optionalArray(Json::IJsonObject* obj, const wchar_t* key, std::array<float, N>& out) {
    ComPtr<Json::IJsonValue> value;
    if (FAILED(obj->GetNamedValue(HStringReference(key).Get(), &value))) return false;
    ComPtr<Json::IJsonArray> array;
    checked(value->GetArray(&array), "layer style");
    require(count(array) == N, "invalid style size");
    for (UINT i = 0; i < N; ++i) {
        double n;
        checked(array->GetNumberAt(i, &n), "style parameter");
        require(std::isfinite(n) && std::abs(n) <= 1e5, "invalid style");
        out[i] = static_cast<float>(n);
    }
    return true;
}

inline Layer parseLayer(Json::IJsonObject* obj) {
    auto f = [obj](const wchar_t* key) { return static_cast<float>(number(obj, key)); };
    boolean shadow = false, seek = false;
    checked(obj->GetNamedBoolean(HStringReference(L"shadow").Get(), &shadow), "shadow");
    ComPtr<Json::IJsonValue> value;
    if (SUCCEEDED(obj->GetNamedValue(HStringReference(L"seek").Get(), &value)))
        checked(value->GetBoolean(&seek), "seek");
    double step = optionalNumber(obj, L"step");
    require(step >= 0 && step <= 4096 && step == std::floor(step) && (seek || !step), "invalid step");
    Layer layer{stringValue(obj, L"path"), number(obj, L"time"),
                {f(L"x"), f(L"y"), f(L"w"), f(L"h")},
                {f(L"sx"), f(L"sy"), f(L"sw"), f(L"sh")},
                f(L"opacity"), f(L"radius"), shadow != 0, seek != 0, static_cast<UINT>(step)};
    layer.sourceStart = optionalNumber(obj, L"sourceStart");
    layer.border = float(optionalNumber(obj, L"border"));
    optionalArray(obj, L"borderRGBA", layer.borderRGBA);
    std::array<float, 7> shadowStyle;
    if (optionalArray(obj, L"shadowStyle", shadowStyle)) layer.shadowStyle = shadowStyle;
    const auto& r = layer.crop;
    require(!layer.path.empty() && layer.path.find(L'\0') == std::wstring::npos &&
            layer.sourceStart >= 0 && layer.border >= 0 && layer.time >= 0 && layer.dest.w > 0 && layer.dest.h > 0 &&
            r.x >= 0 && r.y >= 0 && r.w > 0 && r.h > 0 &&
            r.x + r.w <= 1.00001f && r.y + r.h <= 1.00001f &&
            layer.opacity >= 0 && layer.opacity <= 1 && layer.radius >= 0, "invalid layer");
    return layer;
}

// Windows.Data.Json handles UTF-8 paths, escapes, exponents and nested arrays.
struct Request {
    UINT width, height, size;
    bool jpeg, nv12 = false;
    ComPtr<Json::IJsonArray> frames;

    explicit Request(const std::string& line) {
        require(!line.empty() && line.size() <= 32u * 1024 * 1024, "invalid request size");
        int bytes = static_cast<int>(line.size());
        int chars = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, line.data(), bytes, nullptr, 0);
        require(chars > 0, "invalid UTF-8");
        std::wstring text(chars, L'\0');
        require(MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, line.data(), bytes, text.data(), chars) == chars, "failed to decode UTF-8");
        ComPtr<Json::IJsonValueStatics> json;
        checked(RoGetActivationFactory(HStringReference(L"Windows.Data.Json.JsonValue").Get(),
                                       IID_PPV_ARGS(&json)), "JSON factory");
        ComPtr<Json::IJsonValue> value;
        checked(json->Parse(HStringReference(text.data(), chars).Get(), &value), "parse request");
        ComPtr<Json::IJsonObject> obj;
        checked(value->GetObject(&obj), "request object");
        auto dimension = [&obj](const wchar_t* field) {
            double n = number(obj.Get(), field);
            require(n >= 1 && n <= 8192 && n == std::floor(n), "invalid output size");
            return static_cast<UINT>(n);
        };
        width = dimension(L"width");
        height = dimension(L"height");
        require(number(obj.Get(), L"fps") > 0, "invalid frame rate");
        auto format = stringValue(obj.Get(), L"format");
        jpeg = format == L"jpeg";
        require(jpeg || format == L"bgra", "unknown frame format");
        value.Reset();
        if (SUCCEEDED(obj->GetNamedValue(HStringReference(L"packing").Get(), &value))) {
            require(!jpeg && !(width % 2) && !(height % 2) && stringValue(obj.Get(), L"packing") == L"nv12",
                    "invalid output packing");
            nv12 = true;
        }
        checked(obj->GetNamedArray(HStringReference(L"frames").Get(), &frames), "frames");
        size = count(frames);
        require(size > 0 && size <= 4096 && width * height <= 36000000, "invalid frame count or area");
    }

    std::vector<Layer> at(UINT index) const {
        ComPtr<Json::IJsonArray> layers;
        checked(frames->GetArrayAt(index, &layers), "frame");
        const auto n = count(layers);
        require(n <= 64, "too many layers");
        std::vector<Layer> result;
        result.reserve(n);
        for (UINT i = 0; i < n; ++i) {
            ComPtr<Json::IJsonObject> obj;
            checked(layers->GetObjectAt(i, &obj), "layer");
            result.push_back(parseLayer(obj.Get()));
        }
        return result;
    }
};
