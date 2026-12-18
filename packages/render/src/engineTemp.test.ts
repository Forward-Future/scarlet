import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LOG_CONVERSION_REVISION, logLutFile, logLutText } from "./logConversion.js";
import { drawableLut } from "./lutFile.js";
import { voiceModelFile, voiceModelText } from "./voiceModel.js";
import { VOICE_MODEL_SHA256 } from "./voiceModelData.js";

// Every account on a Linux computer shares /tmp: what another one left there is neither used nor in the way.
let shared: string;
const luts = () => join(shared, "scarlet-log-luts");
beforeEach(() => {
  shared = mkdtempSync(join(tmpdir(), "scarlet-shared-"));
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, shared);
  mkdirSync(luts());
});
afterEach(() => { vi.unstubAllEnvs(); chmodSync(luts(), 0o755); rmSync(shared, { recursive: true, force: true }); });

it("builds its own Log conversion instead of using a file another account left", () => {
  writeFileSync(join(luts(), `clog3-cinemagamut-r${LOG_CONVERSION_REVISION}.cube`), "LUT_3D_SIZE 2\n" + "1 0 0\n".repeat(8));
  const conversion = { curve: "clog3", gamut: "cinemagamut" } as const;
  expect(readFileSync(logLutFile(conversion), "utf8")).toBe(logLutText(conversion));
});

it.skipIf(process.platform === "win32")("converts another camera's Log when the shared folder belongs to another account", () => {
  chmodSync(luts(), 0o555);
  const conversion = { curve: "vlog", gamut: "vgamut" } as const;
  expect(readFileSync(logLutFile(conversion), "utf8")).toBe(logLutText(conversion));
});

it("uses its own voice cleanup model instead of a file another account left", () => {
  writeFileSync(join(shared, `scarlet-voice-${VOICE_MODEL_SHA256.slice(0, 16)}.rnnn`), "not a model\n");
  expect(readFileSync(voiceModelFile()).equals(voiceModelText())).toBe(true);
});

it("keeps every table in one folder of its own, named for its process, and writes them again if the system clears it", () => {
  const conversion = { curve: "slog3", gamut: "sgamut3cine" } as const, look = join(luts(), "look.cube");
  writeFileSync(look, ["LUT_3D_SIZE 2", "LUT_3D_INPUT_RANGE 0 1", ...Array.from({ length: 8 }, () => "1 0 0")].join("\n"));
  const lut = logLutFile(conversion), own = dirname(lut);
  expect([voiceModelFile(), drawableLut(look)!].map(dirname)).toEqual([own, own]);
  // The next start tells by the name whose a killed engine left.
  expect(readdirSync(shared).filter(name => name !== "scarlet-log-luts")).toEqual([expect.stringMatching(`^scarlet-luts-${process.pid}-\\w{6}$`)]);
  if (process.platform !== "win32") expect(statSync(own).mode & 0o077).toBe(0);
  expect(logLutFile(conversion)).toBe(lut);
  rmSync(own, { recursive: true });
  expect(readFileSync(logLutFile(conversion), "utf8")).toBe(logLutText(conversion));
  expect(readFileSync(voiceModelFile()).equals(voiceModelText())).toBe(true);
  expect(readFileSync(drawableLut(look)!, "utf8")).toMatch(/^LUT_3D_SIZE 2\n/);
});
