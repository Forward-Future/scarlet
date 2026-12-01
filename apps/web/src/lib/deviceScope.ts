import type { DeviceIdentity } from "@scarlet/shared";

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
export function rememberDevice(d: Pick<DeviceIdentity,"id"|"name">) {
  try { localStorage.setItem("scarlet.device." + d.id,d.name); } catch { /* Device names are optional. */ }
}
export function deviceName(id:string) {
  try { return localStorage.getItem("scarlet.device." + id) || "Linked device"; } catch { return "Linked device"; }
}

