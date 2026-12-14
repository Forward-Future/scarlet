import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { RealtimeConnection } from "@elevenlabs/elevenlabs-js";
import type { LiveDictationEvent } from "@scarlet/shared";
import { WebSocketServer, type WebSocket } from "ws";
import { bearerToken, isEditorSession, resolveToken } from "../auth.js";
import type { Ctx } from "../context.js";
import { PEER_HEADER } from "../devices/origin.js";
import { spokenTimesToClocks } from "./dictationHints.js";
import { elevenLabsConnectionSignal, elevenLabsCredential, elevenLabsWorkspaceRevision, liveDictationRevision } from "./elevenlabsSetup.js";

function liveOptions(ctx: Ctx) {
  const policy = ctx.repos.settings.liveDictationPolicy();
  const { provider, elevenLabs, language } = policy.settings;
  const modelId = ctx.env.elevenLabsLiveModel;
  if (provider !== "elevenlabs" || !elevenLabs?.liveDictation || !modelId) return;
  const { key, source, workspaceRevision } = elevenLabsCredential(ctx);
  if (!key) return;
  return { key, workspaceRevision, browserSignIn: source === "browser", modelId,
    revision: liveDictationRevision(policy.revision, workspaceRevision),
    policySignal: policy.signal,
    connectionSignal: elevenLabsConnectionSignal(ctx),
    languageCode: language && language !== "auto" ? language : undefined, keyterms: elevenLabs.keyterms };
}

export function localDictationSocket(ctx: Ctx) {
  const server = new WebSocketServer({ noServer: true, maxPayload: 32_000 });
  let active: WebSocket | undefined;
  const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer, url: URL) => {
    const token = url.searchParams.get("token") ?? bearerToken(request.headers.authorization);
    const editor = token && request.headers[PEER_HEADER] !== "1" && resolveToken(ctx, token) && isEditorSession(ctx, token);
    const options = editor && liveOptions(ctx);
    if (!options || url.searchParams.get("elevenLabsConnection") !== options.revision || active || ctx.shutdown.aborted) {
      socket.end(`HTTP/1.1 ${editor ? "409 Conflict" : "401 Unauthorized"}\r\nConnection: close\r\n\r\n`);
      return;
    }
    server.handleUpgrade(request, socket, head, ws => {
      active = ws;
      ws.once("close", () => { if (active === ws) active = undefined; });
      streamDictation(ctx, ws, options);
    });
  };
  return {
    upgrade,
    close: () => {
      active?.terminate();
      server.close();
    },
  };
}

function streamDictation(ctx: Ctx, ws: WebSocket,
  { key, workspaceRevision, browserSignIn, revision, policySignal, connectionSignal, ...options }: NonNullable<ReturnType<typeof liveOptions>>) {
  let source: RealtimeConnection | undefined;
  let ready = false;
  let finishing = false;
  let closed = false;
  let heardAudio = false;
  let committed = "";
  // Audio keeps this alive through pauses. A lost window or provider cannot leave a paid session open.
  const timeout = setTimeout(() => dispose(), 12_000).unref();
  function dispose() {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    ctx.shutdown.removeEventListener("abort", dispose);
    connectionSignal.removeEventListener("abort", connectionChanged);
    policySignal.removeEventListener("abort", settingsChanged);
    source?.close();
    ws.close();
  }

  const send = (event: LiveDictationEvent) => {
    if (ws.readyState !== ws.OPEN || ws.bufferedAmount > 256_000) {
      dispose();
      return;
    }
    ws.send(JSON.stringify(event));
  };
  const joined = (text: string) => [committed, text.trim()].filter(Boolean).join(" ");
  function connectionChanged() {
    if (!closed) send({ type: "connection-changed" });
    dispose();
  }
  function settingsChanged() {
    if (!closed) send({ type: "settings-changed" });
    dispose();
  }
  function permitted() {
    if (closed) return false;
    // Another engine can change and restore consent between packets. Reading the durable revision
    // aborts this session's signal even when the current settings look the same.
    ctx.repos.settings.liveDictationPolicy();
    if (closed) return false;
    if (elevenLabsWorkspaceRevision(ctx) !== workspaceRevision) {
      connectionChanged();
      return false;
    }
    return true;
  }
  const unauthorized = () => {
    if (!permitted()) return;
    if (browserSignIn) send({ type: "sign-in-required" });
    dispose();
  };
  const providerClosed = () => { if (permitted()) dispose(); };
  const providerError = (error: unknown) => {
    if (error instanceof Error && /^Unexpected server response: (?:401|403)$/.test(error.message)) unauthorized();
    else providerClosed();
  };
  ws.once("error", dispose);
  ws.once("close", dispose);
  ctx.shutdown.addEventListener("abort", dispose, { once: true });
  if (connectionSignal.aborted) return connectionChanged();
  connectionSignal.addEventListener("abort", connectionChanged, { once: true });
  if (policySignal.aborted) return settingsChanged();
  policySignal.addEventListener("abort", settingsChanged, { once: true });
  if (!permitted()) return;
  send({ type: "connection", revision });

  ws.on("message", (bytes, binary) => {
    if (!permitted()) return;
    if (!source || !ready || finishing || closed) return dispose();
    try {
      timeout.refresh();
      if (binary && Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length % 2 === 0) {
        heardAudio = true;
        source.send({ audioBase64: bytes.toString("base64") });
      } else if (!binary && bytes.toString() === "finish" && heardAudio) {
        finishing = true;
        source.commit();
      } else {
        dispose();
      }
    } catch {
      dispose();
    }
  });

  async function connect() {
    const { AudioFormat, CommitStrategy, ElevenLabsClient, RealtimeEvents } = await import("@elevenlabs/elevenlabs-js");
    if (!permitted()) return;
    const client = new ElevenLabsClient({ apiKey: key });
    const connection = await client.speechToText.realtime.connect({
      ...options,
      audioFormat: AudioFormat.PCM_16000,
      sampleRate: 16_000,
      commitStrategy: CommitStrategy.MANUAL,
      noVerbatim: true,
    });
    // Keep the SDK's error handler installed even if the editor cancelled during connection setup.
    connection.on(RealtimeEvents.ERROR, providerError);
    connection.on(RealtimeEvents.AUTH_ERROR, unauthorized);
    connection.on(RealtimeEvents.CLOSE, providerClosed);
    if (!permitted()) return connection.close();
    source = connection;
    connection.on(RealtimeEvents.SESSION_STARTED, () => {
      if (!permitted()) return;
      ready = true;
      timeout.refresh();
      send({ type: "ready" });
    });
    connection.on(RealtimeEvents.PARTIAL_TRANSCRIPT, ({ text }) => {
      if (permitted()) send({ type: "preview", text: joined(text) });
    });
    connection.on(RealtimeEvents.COMMITTED_TRANSCRIPT, ({ text }) => {
      if (!permitted()) return;
      committed = joined(text);
      if (finishing) {
        send({ type: "done", text: spokenTimesToClocks(committed) });
        dispose();
      } else {
        send({ type: "preview", text: committed });
      }
    });
  }
  void connect().catch(providerError);
}
