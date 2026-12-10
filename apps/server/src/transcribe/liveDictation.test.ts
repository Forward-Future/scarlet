import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealtimeEvents } from "@elevenlabs/elevenlabs-js";
import { LIVE_DICTATION_PATH, type LiveDictationEvent } from "@scarlet/shared";
import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createApp, type ScarletApp } from "../app.js";
import { editorToken } from "../auth.js";
import { attachWebSocket } from "../ws.js";
import { elevenLabsSetup } from "./elevenlabsSetup.js";

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("@elevenlabs/elevenlabs-js", async importOriginal => ({
  ...await importOriginal<typeof import("@elevenlabs/elevenlabs-js")>(),
  ElevenLabsClient: class {
    speechToText = { realtime: { connect } };
  },
}));

it.each(["local preference", "peer preference", "peer provider", "workspace"])("revokes an active live stream after a %s change", async change => {
  const dataDir = await mkdtemp(join(tmpdir(), "scarlet-live-dictation-"));
  const create = () => createApp({ dataDir, env: {}, skillsSeedDir: join(dataDir, "empty"), log: () => {} });
  const app = create();
  const { ctx } = app;
  ctx.env.elevenLabsKey = "fixture-credential";
  ctx.env.elevenLabsLiveModel = "fixture";
  ctx.repos.settings.update({ transcription: { provider: "elevenlabs", elevenLabs: { liveDictation: true } } });
  const provider = Object.assign(new EventEmitter(), { send: vi.fn(), commit: vi.fn(), close: vi.fn() });
  connect.mockResolvedValue(provider);
  const server = createServer();
  const wss = attachWebSocket(server, ctx);
  let socket: WebSocket | undefined;
  let peer: ScarletApp | undefined;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const revision = elevenLabsSetup(ctx, true).liveDictationRevision!;
    socket = new WebSocket(`ws://127.0.0.1:${port}${LIVE_DICTATION_PATH}?token=${editorToken(ctx)}&elevenLabsConnection=${encodeURIComponent(revision)}`);
    const events: LiveDictationEvent[] = [];
    socket.on("message", data => events.push(JSON.parse(data.toString())));
    await once(socket, "open");
    await vi.waitFor(() => expect(provider.listenerCount(RealtimeEvents.SESSION_STARTED)).toBe(1));
    provider.emit(RealtimeEvents.SESSION_STARTED);
    await vi.waitFor(() => expect(events.at(-1)).toEqual({ type: "ready" }));
    socket.send(Buffer.from([0, 1]));
    await vi.waitFor(() => expect(provider.send).toHaveBeenCalledOnce());

    const closed = once(socket, "close");
    if (change === "workspace") {
      ctx.env.elevenLabsKey = "second-workspace";
      socket.send(Buffer.from([0, 2]));
    } else if (change === "local preference") {
      ctx.repos.settings.update({ transcription: { elevenLabs: { liveDictation: false } } });
    } else {
      peer = create();
      if (change === "peer preference") {
        // Even if a peer changed its mind before the next packet, this session belonged to the earlier consent.
        peer.ctx.repos.settings.update({ transcription: { elevenLabs: { liveDictation: false } } });
        peer.ctx.repos.settings.update({ transcription: { elevenLabs: { liveDictation: true } } });
        socket.send(Buffer.from([0, 2]));
      } else {
        socket.send("finish");
        await vi.waitFor(() => expect(provider.commit).toHaveBeenCalledOnce());
        peer.ctx.repos.settings.update({ transcription: { provider: "none" } });
        provider.emit(RealtimeEvents.COMMITTED_TRANSCRIPT, { text: "Late words." });
      }
    }

    await vi.waitFor(() => expect(events.at(-1)).toEqual({ type: change === "workspace" ? "connection-changed" : "settings-changed" }));
    await closed;
    expect(provider.close).toHaveBeenCalledOnce();
    expect(provider.send).toHaveBeenCalledOnce();
    expect(events.some(event => event.type === "done")).toBe(false);
  } finally {
    socket?.terminate();
    wss.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await peer?.ctx.close();
    await ctx.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
