import { computerKinds, type DeviceIdentity } from "@scarlet/shared";

const valid = (id: string | null) => !!id && /^[a-f0-9-]{36}$/.test(id);
export function projectDevice(path = window.location.pathname, search = window.location.search) {
  if (!path.startsWith("/p/")) return "";
  const chosen = new URLSearchParams(search).get("device");
  if (valid(chosen)) return chosen!;
  return "";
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

