import { afterEach, expect, it } from "vitest";
import { vaapiDevices, platformDecodeArgs, platformDecoder, platformDecoderFailed, resetPlatformDecoder } from "./platformDecode.js";

afterEach(() => resetPlatformDecoder());

const offers = (...names: string[]) => async () => new Set(names);

it("reads HEVC with the graphics chip on Windows and Linux when FFmpeg offers its decoder", async () => {
  expect(await platformDecoder(undefined, "win32", () => false, offers("cuda", "d3d11va"))).toBe("d3d11va-hevc");
  expect(await platformDecoder(undefined, "linux", () => true, offers("vaapi"))).toMatchObject({ device: "/dev/dri/renderD128" });
  expect(platformDecodeArgs("d3d11va-hevc")).toEqual(["-hwaccel", "d3d11va"]);
  expect(platformDecodeArgs({ device: "/dev/dri/renderD128", remaining: [] })).toEqual(["-hwaccel", "vaapi", "-hwaccel_device", "/dev/dri/renderD128"]);
});

it("leaves the CPU to decode where there's no chip to open, no decoder in the build, or on a Mac", async () => {
  expect(await platformDecoder(undefined, "linux", () => false, offers("vaapi"))).toBeUndefined();
  expect(await platformDecoder(undefined, "win32", () => true, offers("dxva2"))).toBeUndefined();
  expect(await platformDecoder(undefined, "darwin", () => true, offers("videotoolbox"))).toBeUndefined();
});

it("stops asking the chip once a render with it failed", async () => {
  platformDecoderFailed("d3d11va-hevc", new Error("Device creation failed"));
  expect(await platformDecoder(undefined, "win32", () => true, offers("d3d11va"))).toBeUndefined();
});

it("discovers alternate Linux DRM render nodes when renderD128 is absent", () => {
  expect(vaapiDevices(p => !p.endsWith("128"), () => ["card0", "renderD130", "renderD129"])).toEqual(["/dev/dri/renderD129", "/dev/dri/renderD130"]);
  expect(platformDecodeArgs({ device: "/dev/dri/renderD129", remaining: [] })).toEqual(["-hwaccel", "vaapi", "-hwaccel_device", "/dev/dri/renderD129"]);
});
