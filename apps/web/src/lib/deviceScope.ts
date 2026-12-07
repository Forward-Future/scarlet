import { computerKinds, type DeviceIdentity, type LinkedComputer } from "@scarlet/shared";

/** Older computers only send the online flag. An explicit reconnecting state takes precedence. */
export function peerStatus(peer: Pick<LinkedComputer, "online" | "status">) {
  return peer.status ?? (peer.online ? "online" : "offline");
}

const valid = (id: string | null) => !!id && /^[a-f0-9-]{36}$/.test(id);
export function projectDevice(path = window.location.pathname, search = window.location.search) {
  if (!path.startsWith("/p/")) return "";
  const chosen = new URLSearchParams(search).get("device");
  if (valid(chosen)) return chosen!;
  return "";
}
/** Where the window is, or is going. */
type Place = { pathname: string; search: string };
/**
 * Whether a page belongs to another computer than `device`, the one the window is on, which takes loading the window
 * again. Settings doesn't: it opens over the project, whose computer stays connected (lib/computerApi.ts).
 */
export function changesComputer(from: Place, to: Place, device: string) {
  if (to.pathname.startsWith("/settings")) return false;
  const next = projectDevice(to.pathname, to.search);
  return next !== device && (!!next || !to.pathname.startsWith("/p/") || to.pathname !== from.pathname);
}
export function projectAddress(id:string, device?:string, media = false) {
  const params = new URLSearchParams();
  if (device) params.set("device",device);
  if (media) params.set("panel","media");
  return "/p/" + encodeURIComponent(id) + (params.size ? "?" + params : "");
}
export function rememberDevice(d: DeviceIdentity) {
  try {
    localStorage.setItem("scarlet.device." + d.id, d.name);
    if (d.kind) localStorage.setItem("scarlet.deviceKind." + d.id, d.kind);
  } catch { /* Device labels are optional. */ }
}
export function deviceName(id:string) {
  try { return localStorage.getItem("scarlet.device." + id) || "Linked device"; } catch { return "Linked device"; }
}

export function rememberedDevice(id: string): DeviceIdentity {
  const name = deviceName(id);
  try {
    const saved = localStorage.getItem("scarlet.deviceKind." + id);
    return { id, name, kind: computerKinds.find(kind => kind === saved) };
  } catch { return { id, name }; }
}

const LOCAL_DEVICE_KEY = "scarlet.localDevice";

export function rememberLocalDevice(d: DeviceIdentity) {
  try {
    localStorage.setItem(LOCAL_DEVICE_KEY, JSON.stringify({ id: d.id, name: d.name, ...(d.kind && { kind: d.kind }) }));
  } catch { /* Device labels are optional. */ }
}

export function rememberedLocalDevice(): DeviceIdentity | null {
  try {
    const raw = localStorage.getItem(LOCAL_DEVICE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DeviceIdentity>;
    if (typeof parsed.id !== "string" || !parsed.id || typeof parsed.name !== "string" || !parsed.name) return null;
    const kind = computerKinds.find(k => k === parsed.kind);
    return { id: parsed.id, name: parsed.name, ...(kind && { kind }) };
  } catch { return null; }
}

export function clearRememberedLocalDevice() {
  try { localStorage.removeItem(LOCAL_DEVICE_KEY); } catch { /* Device labels are optional. */ }
}

