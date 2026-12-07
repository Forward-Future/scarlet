import { fnum } from "./exec.js";

function roundedCornersCoverageExpr(cornerRadius: number): string {
  // Only pixels in the four corner squares need the distance to the arc.
  // Fade the source alpha across one displayed pixel at its boundary.
  const radius = `min(W,H)*${fnum(cornerRadius)}`;
  const edgeX = "min(X+0.5,W-X-0.5)", edgeY = "min(Y+0.5,H-Y-0.5)";
  const arc = `clip(${radius}+0.5-hypot(${radius}-${edgeX},${radius}-${edgeY}),0,1)`;
  return `if(lt(max(${edgeX},${edgeY}),${radius}),${arc},1)`;
}

/** Reuse the first frame's rounded alpha only when the shape and incoming alpha stay fixed. */
export function roundedCornersFilter(cornerRadius: number, name?: string, tenBit = false): string {
  const coverage = roundedCornersCoverageExpr(cornerRadius);
  if (name) return repeatCoverageAlpha(coverage, name, tenBit);
  return `geq=lum='p(X,Y)':a='alpha(X,Y)*${coverage}':i=nearest`;
}

/**
 * Draw a stationary coverage expression (`0..1`) against a fixed incoming alpha once on frame 0.
 * Evaluates `geq` on the extracted alpha plane alone, preserving each frame's luma, chroma, and
 * original timebase (`alphamerge` in 8-bit, `mergeplanes` in 10-bit).
 */
export function repeatCoverageAlpha(covExpr: string, name: string, tenBit = false): string {
  if (tenBit) {
    return `split[${name}a][${name}b];[${name}a]extractplanes=y+u+v+a[${name}y][${name}u][${name}v][${name}aa];[${name}b]trim=end_frame=1,extractplanes=a,geq=lum='p(X,Y)*${covExpr}':i=nearest[${name}m];[${name}aa][${name}m]blend=all_mode=normal:all_opacity=0:eof_action=repeat[${name}am];[${name}y][${name}u][${name}v][${name}am]mergeplanes=0x00102030:yuva420p10le`;
  }
  return `split[${name}a][${name}b];[${name}b]trim=end_frame=1,alphaextract,geq=lum='p(X,Y)*${covExpr}':i=nearest[${name}m];[${name}a][${name}m]alphamerge`;
}
