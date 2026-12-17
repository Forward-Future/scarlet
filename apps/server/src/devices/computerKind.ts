import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { computerKindFromName, type ComputerKind } from "@scarlet/shared";

const exec = promisify(execFile);
const options = { timeout: 5000, windowsHide: true };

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

/** Built-in battery detection for macOS fallback when system_profiler is slow or unavailable. */
export function macBatteryIsBuiltIn(output: string): boolean {
  return /"built-in"\s*=\s*Yes\b/i.test(output);
}

async function detectDarwinComputerKind(): Promise<ComputerKind | undefined> {
  try {
    const { stdout } = await exec("/usr/sbin/system_profiler", ["-json", "SPHardwareDataType"], options);
    const model = JSON.parse(stdout).SPHardwareDataType?.[0]?.machine_name;
    const kind = typeof model === "string" ? computerKindFromName(model) : undefined;
    if (kind) return kind;
  } catch { /* Fall back to faster kernel and IOKit probes below. */ }
  try {
    const { stdout } = await exec("/usr/sbin/sysctl", ["-n", "hw.model"], options);
    const kind = computerKindFromName(stdout.trim());
    if (kind) return kind;
  } catch { /* Apple Silicon model IDs (e.g. Mac17,7) need a battery check to identify laptops. */ }
  try {
    const { stdout } = await exec("/usr/sbin/ioreg", ["-rc", "AppleSmartBattery", "-d", "1"], options);
    if (macBatteryIsBuiltIn(stdout)) return "laptop";
  } catch { /* Desktop Macs have no built-in battery. */ }
  return undefined;
}

/** Whether what a system says of its batteries is that one is being used up. Windows has numbers of its own for one that is low (4) or nearly empty (5). */
export function runsOnBattery(platform: NodeJS.Platform, output: string): boolean {
  return (platform === "darwin" ? /'Battery Power'/ : platform === "win32" ? /^\s*[145]\s*$/m : /^Discharging$/m).test(output);
}

/** Whether this computer runs on its battery now. One that has none, or can't say, is plugged in. `quit` ends the question: PowerShell takes a second or more to answer. */
export async function onBattery(quit?: AbortSignal): Promise<boolean> {
  try {
    if (process.platform === "darwin") return runsOnBattery("darwin", (await exec("/usr/bin/pmset", ["-g", "batt"], { ...options, signal: quit })).stdout);
    if (process.platform === "win32") {
      return runsOnBattery("win32", (await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "(Get-CimInstance Win32_Battery).BatteryStatus"], { ...options, signal: quit })).stdout);
    }
    const supplies = "/sys/class/power_supply";
    const states = (await readdir(supplies)).filter(name => name.startsWith("BAT")).map(name => readFile(`${supplies}/${name}/status`, "utf8"));
    return runsOnBattery(process.platform, (await Promise.all(states)).join("\n"));
  } catch { return false; }
}

export async function detectComputerKind(): Promise<ComputerKind | undefined> {
  try {
    if (process.platform === "darwin") return await detectDarwinComputerKind();
    if (process.platform === "win32") {
      const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "(Get-CimInstance Win32_SystemEnclosure).ChassisTypes"], options);
      return chassisKind(stdout);
    }
    if (process.platform === "linux") return chassisKind(await readFile("/sys/class/dmi/id/chassis_type", "utf8"));
  } catch { /* Some computers don't report their enclosure. Linking still works. */ }
  return undefined;
}
