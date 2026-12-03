import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { computerKindFromName, type ComputerKind } from "@scarlet/shared";

const exec = promisify(execFile);
const options = { timeout: 2500, windowsHide: true };

/** Windows and Linux both report SMBIOS enclosure types. Ignore docks and unidentified enclosures. */
export function chassisKind(types: string): ComputerKind | undefined {
  for (const type of types.trim().split(/\s+/).map(Number)) {
    if ([8, 9, 10, 14, 31, 32].includes(type)) return "laptop";
    if ([23, 28, 29].includes(type)) return "server";
    if (type === 13) return "all-in-one";
    if ([3, 4, 5, 6, 7, 15, 35].includes(type)) return "desktop";
  }
  return undefined;
}

export async function detectComputerKind(): Promise<ComputerKind | undefined> {
  try {
    if (process.platform === "darwin") {
      const { stdout } = await exec("/usr/sbin/system_profiler", ["-json", "SPHardwareDataType"], options);
      const model = JSON.parse(stdout).SPHardwareDataType?.[0]?.machine_name;
      return typeof model === "string" ? computerKindFromName(model) : undefined;
    }
    if (process.platform === "win32") {
      const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "(Get-CimInstance Win32_SystemEnclosure).ChassisTypes"], options);
      return chassisKind(stdout);
    }
    if (process.platform === "linux") return chassisKind(await readFile("/sys/class/dmi/id/chassis_type", "utf8"));
  } catch { /* Some computers don't report their enclosure. Linking still works. */ }
  return undefined;
}
