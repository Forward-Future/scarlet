/** Render camera views from a complete, monoscopic equirectangular picture. */
import fs from "node:fs/promises";
import { sphericalCameraAt, type SphericalCamera, type SphericalCameraPose } from "@scarlet/timeline";
import { MissingFilterError, ffmpegFilters, fnum } from "./exec.js";
import { escapeFilterPath } from "./filterPath.js";

/** v360 derives horizontal and vertical angles from the diagonal and output size. */
function diagonalFov(fov: number, width: number, height: number): number {
  return Math.atan(Math.tan(fov * Math.PI / 360) * Math.hypot(1, height / width)) * 360 / Math.PI;
}

export function sphericalViewFilter(pose: SphericalCameraPose, width: number, height: number, name?: string): string {
  return `v360${name ? `@${name}` : ""}=input=e:output=flat:w=${width}:h=${height}:interp=linear:` +
    `yaw=${fnum(pose.yaw)}:pitch=${fnum(pose.pitch)}:roll=${fnum(pose.roll)}:` +
    `d_fov=${fnum(diagonalFov(pose.fov, width, height))}:reset_rot=1`;
}

export const clearSphericalMapping = ["sidedata=mode=delete:type=SPHERICAL", "sidedata=mode=delete:type=STEREO3D", "setsar=1"];

export async function requireSphericalFilters(ffmpegPath?: string, animated = false): Promise<void> {
  const available = await ffmpegFilters(ffmpegPath).catch(() => undefined);
  if (!available?.size) return;
  for (const name of animated ? ["v360", "sidedata", "sendcmd"] : ["v360", "sidedata"]) {
    if (!available.has(name)) {
      throw new MissingFilterError(name, `360° reframing needs the FFmpeg ${name} filter. Install the full FFmpeg build recommended by Scarlet and try again.`);
    }
  }
}

/** Sample the saved camera on the exact project-frame clock. The graph owns the temporary command file. */
export async function sphericalLayerFilters(camera: SphericalCamera, width: number, height: number, name: string, file: string,
  fps: number, start: number, end: number, clipOffset: number, ffmpegPath?: string): Promise<string[]> {
  const initial = sphericalCameraAt(camera, start / fps + clipOffset);
  const timers: string[] = [];
  if (camera.keyframes && camera.keyframes.length > 1) {
    const angles = ({ yaw, pitch, roll, fov }: SphericalCameraPose) => [yaw, pitch, roll, diagonalFov(fov, width, height)].map(n => fnum(n));
    const properties = ["yaw", "pitch", "roll", "d_fov"];
    let prior = angles(initial);
    for (let frame = start + 1; frame < end; frame++) {
      const next = angles(sphericalCameraAt(camera, frame / fps + clipOffset));
      const commands = properties.flatMap((property, i) =>
        prior[i] === next[i] ? [] : [`v360@${name} ${property} ${next[i]}`]);
      // Put the command interval's edges halfway between ticks to tolerate time-base rounding.
      if (commands.length) timers.push(`${fnum((frame - 0.5) / fps)}-${fnum((frame + 0.5) / fps)} ${commands.join(",")};`);
      prior = next;
    }
  }
  await requireSphericalFilters(ffmpegPath, timers.length > 0);
  if (timers.length) await fs.writeFile(file, timers.join("\n"));
  return [
    ...(timers.length ? [`sendcmd=f=${escapeFilterPath(file)}`] : []),
    sphericalViewFilter(initial, width, height, name),
    ...clearSphericalMapping,
  ];
}
