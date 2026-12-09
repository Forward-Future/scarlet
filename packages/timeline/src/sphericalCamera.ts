import { z } from "zod/v3";
import { eased, KeyframeEase } from "./easing.js";

/** A rectilinear view relative to the centre of an equirectangular image, in degrees. */
export const SphericalCameraPose = z.object({
  /** Positive turns right. */
  yaw: z.number().finite().min(-180).max(180),
  /** Positive looks up. */
  pitch: z.number().finite().min(-90).max(90),
  roll: z.number().finite().min(-180).max(180).default(0),
  /** Horizontal field of view. */
  fov: z.number().finite().min(1).max(170),
});
export type SphericalCameraPose = z.infer<typeof SphericalCameraPose>;

const SphericalCameraKeyframe = SphericalCameraPose.extend({
  /** Clip-local timeline seconds. Trims may leave preceding keys before zero. */
  time: z.number().finite(),
  ease: KeyframeEase.default("linear"),
});

export const SphericalCamera = SphericalCameraPose.extend({
  keyframes: z.array(SphericalCameraKeyframe).optional(),
}).superRefine(({ keyframes }, ctx) => {
  keyframes?.forEach((key, index) => {
    if (index > 0 && key.time <= keyframes[index - 1]!.time) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["keyframes", index, "time"],
        message: "Camera keyframe times must be strictly increasing",
      });
    }
  });
});
export type SphericalCamera = z.infer<typeof SphericalCamera>;

function wrapAngle(angle: number): number {
  return ((angle + 180) % 360 + 360) % 360 - 180;
}

/** A keyed camera holds its first and last poses and takes the shortest turn across the panorama seam. */
export function sphericalCameraAt(camera: SphericalCamera, time: number): SphericalCameraPose {
  const keys = camera.keyframes;
  if (!keys?.length) {
    return { yaw: camera.yaw, pitch: camera.pitch, roll: camera.roll, fov: camera.fov };
  }
  const after = keys.findIndex(key => key.time > time);
  const from = keys[after < 0 ? keys.length - 1 : Math.max(0, after - 1)]!;
  const to = after > 0 ? keys[after] : undefined;
  if (!to) return { yaw: from.yaw, pitch: from.pitch, roll: from.roll, fov: from.fov };
  const t = eased(from.ease, (time - from.time) / (to.time - from.time));
  return {
    yaw: wrapAngle(from.yaw + wrapAngle(to.yaw - from.yaw) * t),
    pitch: Math.max(-90, Math.min(90, from.pitch + (to.pitch - from.pitch) * t)),
    roll: wrapAngle(from.roll + wrapAngle(to.roll - from.roll) * t),
    fov: Math.max(1, Math.min(170, from.fov + (to.fov - from.fov) * t)),
  };
}

export function shiftSphericalCamera(camera: SphericalCamera | undefined, offset: number): SphericalCamera | undefined {
  if (!camera?.keyframes?.length || offset === 0) return camera;
  return { ...camera, keyframes: camera.keyframes.map(key => ({ ...key, time: key.time + offset })) };
}
