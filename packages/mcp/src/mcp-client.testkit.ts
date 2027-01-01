import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ScarletClient } from "@scarlet/shared";
import { createScarletMcpServer, type ScarletMcpContext } from "./server.js";

export async function connectTestClient(baseUrl: string, ctx: Partial<ScarletMcpContext> = {}): Promise<Client> {
  const server = createScarletMcpServer(new ScarletClient({ baseUrl, token: "tok" }), {
    projectId: "prj_test", agent: "claude", author: { type: "agent", id: "claude", name: "claude", model: "opus" }, ...ctx,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const c = new Client({ name: "test", version: "0" });
  await c.connect(b);
  return c;
}
