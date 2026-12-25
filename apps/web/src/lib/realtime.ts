/**
 * WebSocket connection with auto-reconnect. Parsed WsEvents fan out to the
 * zustand stores. In mock mode the MockClient's emitter stands in for the
 * socket so the UI behaves identically.
 */
import { WsEvent } from "@scarlet/shared";
import type { WsClientMessage } from "@scarlet/shared";
import { activeDevice, api, IS_MOCK, localApi, mockClient } from "./client";
import { showsThisComputer } from "./computerApi";
import { appLog, errorName, withoutAddresses } from "./appLog";
import { reportImportCheck } from "./upload";
import { useHostsStore } from "../stores/hosts";
import { applyLinkedProjectHost } from "../stores/computerScope";
import { closeTrashedTab, tabKey } from "../stores/projectTabs";
import { useProjectStore } from "../stores/project";
import { useSkillsStore } from "../stores/skills";
import { useStyleGuidesStore } from "../stores/styleGuides";
import { useLearnStore } from "../stores/learn";
import { useYouTubeStore } from "../stores/youtube";
import { useUiStore } from "../stores/ui";

let socket: WebSocket | null = null;
let currentProjectId: string | null = null;
let confirmedProjectId: string | null = null;
/**
 * A project read waiting for the engine to confirm it is listening. `sent` is false while it waits for the connection
 * itself to open: the subscription is asked for then, and the read goes ahead once it is confirmed.
 */
let pendingSubscription: { id: string; done: Promise<void>; finish(): void; sent: boolean; wait(): void } | undefined;
let attempts = 0;
let connectedBefore = false;
/** True once a connect attempt has failed before the current session opened, even if `reconnectRealtime` resets `attempts`. */
let missedConnection = false;
let reconnectTimer: number | null = null;
let pingTimer: number | null = null;
let stopped = true;
/** `WebSocket.CONNECTING`, which a stand-in socket may leave out. */
const CONNECTING = 0;
/** Failed tries, about fifteen seconds of them, before the window says it is offline instead of reconnecting. */
const OFFLINE_AFTER = 5;
/**
 * What the window says while the socket is down. Scarlet keeps trying the whole time, so the waits between tries read
 * as reconnecting too, not as offline with a blink of reconnecting at each try. Once it has failed for a while it
 * says offline and stays there until a try gets through.
 */
const downStatus = () => stopped || attempts >= OFFLINE_AFTER ? "closed" as const : "connecting" as const;

/**
 * What the engine told the window, by kind, with the ids it was about: the reason a list, a card or the player
 * changed without the editor touching anything. A run's stream of the same kind is one line with a count.
 */
function logEvent(ev: WsEvent) {
  const about: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(ev)) {
    if (name === "type") continue;
    if (typeof value === "string" && /Id$/.test(name)) about[name.replace(/Id$/, "")] = value;
    else if (value && typeof value === "object" && typeof (value as { id?: unknown }).id === "string") {
      const { id, state } = value as { id: string; state?: unknown };
      about[name] = typeof state === "string" ? `${id}:${state}` : id;
    }
  }
  // Count consecutive successes together, keeping the most recent id. Every event still reaches the stores.
  let key: string;
  if (ev.type === "task.event") key = `task.event/${ev.taskId}`;
  else if (ev.type === "render.updated" && ev.render.state === "done" && ev.render.quality === "preview" &&
      (ev.render.kind === "playback" || ev.render.kind === "segment")) {
    key = `preview/${ev.projectId}/${ev.render.version}/${ev.render.kind}`;
  } else key = `${ev.type}/${JSON.stringify(about)}`;
  appLog("realtime", ev.type, about, { key });
}

export function dispatchWsEvent(ev: WsEvent) {
  logEvent(ev);
  switch (ev.type) {
    case "activity.added": {
      // The engine sends a project event to subscribers and a library event for background tabs.
      const id = ev.projectId ?? ev.entry.data.projectId;
      if (ev.entry.type === "project.deleted" && typeof id === "string") closeTrashedTab(tabKey(id, activeDevice));
      return;
    }
    case "watched_folders.updated":
      window.dispatchEvent(new CustomEvent("scarlet:watched-folders", { detail: { projectId: ev.projectId } }));
      return;
    case "media_import_access.updated":
      window.dispatchEvent(new Event("scarlet:media-import-access"));
      if (ev.preferencesChanged && (!activeDevice || showsThisComputer())) {
        void useHostsStore.getState().load();
        window.dispatchEvent(new Event("scarlet:media-preferences"));
      }
      return;
    case "media.import.checking":
      reportImportCheck(ev.importId, ev.fraction);
      return;
    case "host.updated":
      useHostsStore.getState().apply(ev.host);
      return;
    case "host.quota_refresh":
    case "host.refresh_agents":
      return;
    case "skill.updated":
      // Names are unique: one another computer's copy took the place of is gone.
      useSkillsStore.setState(s => ({ skills: s.skills.filter(old => old.name !== ev.skill.name || old.id === ev.skill.id) }));
      useSkillsStore.getState().apply(ev.skill);
      return;
    case "skill.deleted":
      useSkillsStore.getState().removeLocal(ev.skillId);
      return;
    case "style_guide.updated":
      useStyleGuidesStore.getState().apply(ev.styleGuide);
      return;
    case "style_guide.deleted":
      useStyleGuidesStore.getState().removeLocal(ev.styleGuideId);
      return;
    case "learn_session.updated":
      useLearnStore.getState().apply(ev.learnSession);
      return;
    case "learn_session.deleted":
      useLearnStore.getState().removeLocal(ev.learnSessionId);
      return;
    case "youtube.connection.updated":
      useYouTubeStore.getState().applyStatus(ev.status);
      return;
    case "youtube.upload.updated":
      useYouTubeStore.getState().applyUpload(ev.upload);
      return;
    case "task_models.updated":
      void useHostsStore.getState().load();
      window.dispatchEvent(new Event("scarlet:media-preferences"));
      return;
    case "devices.updated":
      window.dispatchEvent(new CustomEvent("scarlet:device-change", { detail: ev.type }));
      return;
    case "notification":
      // The window shows no list of notifications.
      return;
    default:
      useProjectStore.getState().applyEvent(ev);
  }
}

function send(msg: WsClientMessage) {
  if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
}

export function leaveProject(projectId: string) {
  if (currentProjectId !== projectId) return;
  send({ type: "unsubscribe", projectId });
  currentProjectId = null;
  confirmedProjectId = null;
  pendingSubscription?.finish();
}

export function subscribeProject(projectId: string) {
  if (currentProjectId !== projectId) {
    if (currentProjectId) send({ type: "unsubscribe", projectId: currentProjectId });
    pendingSubscription?.finish();
    confirmedProjectId = null;
  }
  currentProjectId = projectId;
  // A connection still opening is waited for too: a read made before it opens would be made again once it does, as
  // it could miss what the engine did in between.
  const opening = !!socket && socket.readyState === CONNECTING;
  if (!socket || (!opening && socket.readyState !== WebSocket.OPEN) || confirmedProjectId === projectId) return;
  if (pendingSubscription?.id === projectId) return pendingSubscription.done;
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  let timer: number | undefined;
  // A replacement or older engine can go away before confirming the subscription.
  const finish = () => {
    window.clearTimeout(timer);
    pendingSubscription = undefined;
    release();
  };
  // A second for the engine to confirm, from when the subscription is asked for. The project is read anyway after it.
  // Until the engine confirms, nothing it does there reaches the window.
  const wait = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      if (pending.sent) appLog("realtime", "subscribe-unconfirmed", { project: projectId }, { level: "warn" });
      finish();
    }, 1000);
  };
  const pending = { id: projectId, done, finish, sent: !opening, wait };
  pendingSubscription = pending;
  wait();
  if (!opening) {
    appLog("realtime", "subscribe", { project: projectId });
    send({ type: "subscribe", projectId });
  }
  return done;
}

function connect() {
  if (stopped) return;
  useUiStore.getState().setWsStatus(downStatus());
  let ws: WebSocket;
  try {
    ws = new WebSocket(api.wsUrl());
  } catch (error) {
    appLog("realtime", "connect-failed", { attempt: attempts + 1, project: currentProjectId ?? undefined,
      name: errorName(error) }, { level: "warn" });
    scheduleReconnect();
    useUiStore.getState().setWsStatus(downStatus());
    return;
  }
  socket = ws;
  // A message the window can't read is dropped. Each kind is logged once a connection: an engine that sends one
  // sends it again and again.
  const unread = new Set<string>();
  const unreadable = (fields: Record<string, unknown>) => {
    const kind = JSON.stringify(fields);
    if (unread.has(kind)) return;
    unread.add(kind);
    appLog("realtime", "unreadable", fields, { level: "warn" });
  };
  ws.onopen = () => {
    if (socket !== ws || stopped) return;
    const reconnected = connectedBefore || attempts > 0 || missedConnection;
    connectedBefore = true;
    missedConnection = false;
    appLog("realtime", "connected", { after: attempts ? `${attempts} tries` : undefined, project: currentProjectId ?? undefined });
    attempts = 0;
    useUiStore.getState().setWsStatus("open");
    // A read that waited for this connection asks for its project now, and reads it once that is confirmed. Any other
    // read of the open project was made without the engine listening and may have missed edits: it is made again.
    const waiting = pendingSubscription && !pendingSubscription.sent && pendingSubscription.id === currentProjectId ? pendingSubscription : undefined;
    if (waiting) {
      waiting.sent = true;
      appLog("realtime", "subscribe", { project: waiting.id });
      send({ type: "subscribe", projectId: waiting.id });
      waiting.wait();
    } else if (currentProjectId) void useProjectStore.getState().load(currentProjectId);
    if (pingTimer !== null) window.clearInterval(pingTimer);
    pingTimer = window.setInterval(() => send({ type: "ping" }), 25_000);
    if (!activeDevice) window.dispatchEvent(new Event("scarlet:media-import-access"));
    if (reconnected) window.dispatchEvent(new Event("scarlet:reconnected"));
  };
  ws.onmessage = (e) => {
    let raw: unknown;
    try {
      raw = JSON.parse(typeof e.data === "string" ? e.data : "");
    } catch {
      if (socket === ws) unreadable({ reason: "not JSON" });
      return;
    }
    const parsed = WsEvent.safeParse(raw);
    if (socket !== ws) return;
    if (!parsed.success) {
      const type = (raw as { type?: unknown } | null)?.type;
      // The answer to a ping is not an event.
      if (type !== "pong") unreadable({ type: typeof type === "string" ? type.slice(0, 40) : undefined, at: parsed.error.issues[0]?.path.join(".") || undefined });
      return;
    }
    if (activeDevice && (parsed.data.type === "media_import_access.updated" || parsed.data.type === "watched_folders.updated")) return;
    if (parsed.data.type === "project.subscribed") {
      if (parsed.data.projectId === currentProjectId) {
        if (!parsed.data.found) appLog("realtime", "project-unknown", { project: parsed.data.projectId }, { level: "warn" });
        confirmedProjectId = parsed.data.found ? currentProjectId : null;
        pendingSubscription?.finish();
      }
    } else if (showsThisComputer() && parsed.data.type === "host.updated") {
      applyLinkedProjectHost(parsed.data.host);
    } else if (!showsThisComputer() || !OWN_NEWS.has(parsed.data.type)) dispatchWsEvent(parsed.data);
  };
  ws.onclose = (e) => {
    if (socket !== ws) return;
    // Until it reconnects, nothing the engine does reaches the window: lists and progress go stale.
    if (!stopped) appLog("realtime", "disconnected", { code: e.code, reason: e.reason ? withoutAddresses(e.reason) : undefined, clean: e.wasClean }, { level: "warn" });
    socket = null;
    confirmedProjectId = null;
    pendingSubscription?.finish();
    if (pingTimer !== null) window.clearInterval(pingTimer);
    pingTimer = null;
    scheduleReconnect();
    useUiStore.getState().setWsStatus(downStatus());
  };
  ws.onerror = () => {
    if (socket === ws && !stopped) appLog("realtime", "socket-error", { attempt: attempts + 1, project: currentProjectId ?? undefined }, { level: "warn" });
    ws.close();
  };
}

function scheduleReconnect() {
  if (stopped || reconnectTimer !== null) return;
  missedConnection = true;
  const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempts, 5)) + Math.random() * 500;
  attempts++;
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

/**
 * The engine says it is ready again: connect now instead of waiting out a backoff that can be half a minute long. A
 * restart on the same address looks like no change to everything else, so `force` drops any stale socket still marked
 * open before opening a fresh one.
 */
export function reconnectRealtime(force = false) {
  if (stopped || IS_MOCK) return;
  if (!force && socket && socket.readyState <= WebSocket.OPEN) return;
  if (force && socket) {
    const stale = socket;
    socket = null;
    confirmedProjectId = null;
    pendingSubscription?.finish();
    if (pingTimer !== null) {
      window.clearInterval(pingTimer);
      pingTimer = null;
    }
    stale.close();
  }
  if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
  reconnectTimer = null;
  attempts = 0;
  connect();
}

/** The window is on another computer now. Its connection is a first one: nothing was missed while it was down. */
export function moveRealtime() {
  connectedBefore = false;
  missedConnection = false;
  reconnectRealtime(true);
}

/** What a computer reports of itself rather than of a project: the lists Settings shows. */
const OWN_NEWS: ReadonlySet<WsEvent["type"]> = new Set<WsEvent["type"]>(["host.updated", "skill.updated", "skill.deleted", "style_guide.updated",
  "style_guide.deleted", "learn_session.updated", "learn_session.deleted", "youtube.connection.updated", "youtube.upload.updated", "devices.updated", "task_models.updated"]);

/**
 * A linked project keeps its own connection. This one carries local import requests, the progress of files still being
 * copied into this computer's projects and, while Settings is open, this computer's news, such as a sign-in that went
 * through. Returns a stop function.
 */
export function followThisComputer(): () => void {
  let ws: WebSocket | undefined;
  let retry: number | undefined;
  let left = false;
  let openedOnce = false;
  const follow = () => {
    ws = new WebSocket(localApi().wsUrl());
    ws.onopen = () => {
      if (left) return;
      window.dispatchEvent(new Event("scarlet:media-import-access"));
      if (openedOnce && showsThisComputer()) window.dispatchEvent(new Event("scarlet:reconnected"));
      openedOnce = true;
    };
    ws.onmessage = e => {
      let raw: unknown;
      try { raw = JSON.parse(String(e.data)); } catch { return; }
      const parsed = WsEvent.safeParse(raw);
      if (!left && parsed.success && (parsed.data.type === "media_import_access.updated" || parsed.data.type === "media.import.checking" ||
          (showsThisComputer() && OWN_NEWS.has(parsed.data.type)))) dispatchWsEvent(parsed.data);
    };
    ws.onclose = () => { if (!left) retry = window.setTimeout(follow, 2000); };
  };
  follow();
  return () => {
    left = true;
    window.clearTimeout(retry);
    ws?.close();
  };
}

/** Start the realtime connection; returns a stop function. */
export function startRealtime(): () => void {
  stopped = false;
  // Tries counted against a connection that was stopped say nothing about this one.
  attempts = 0;
  connectedBefore = false;
  missedConnection = false;
  if (IS_MOCK) {
    const mock = mockClient();
    const off = mock?.events.on(dispatchWsEvent);
    useUiStore.getState().setWsStatus("open");
    return () => {
      off?.();
      stopped = true;
      useUiStore.getState().setWsStatus("closed");
    };
  }
  connect();
  return () => {
    stopped = true;
    if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (pingTimer !== null) window.clearInterval(pingTimer);
    pingTimer = null;
    confirmedProjectId = null;
    pendingSubscription?.finish();
    socket?.close();
    socket = null;
    useUiStore.getState().setWsStatus("closed");
  };
}
