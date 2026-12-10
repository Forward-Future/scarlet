import { randomBytes } from "node:crypto";

// A workspace bearer can set the peer header itself. Only the authenticated link receiver can supply this
// process-local proof. It is never accepted over the link or included in responses.
const proof = randomBytes(32).toString("hex");
const header = "x-scarlet-connector-peer";

export function linkedConnectorRoute(path: string, method: string) {
  const route = /^\/api\/connectors\/[a-z0-9-]+\/(status|search|projects\/[\w-]+\/imports(?:\/[a-f0-9-]+)?)$/.exec(path)?.[1];
  if (!route) return false;
  if (route === "status") return method === "GET";
  if (route === "search") return method === "POST";
  return method === "POST" || (method === "GET" && route.endsWith("/imports"));
}

export function markConnectorPeer(headers: Record<string, string>) {
  headers[header] = proof;
}

export function verifiedConnectorPeer(req: Request) {
  return req.headers.get(header) === proof && linkedConnectorRoute(new URL(req.url).pathname, req.method);
}
