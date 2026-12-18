import "./cutSummaries.testkit.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ScarletClient, Task } from "@scarlet/shared";
import { applyOps, clipEnd, emptyTimeline, makeMediaClip, sourceAt, type MediaClip, type Timeline, type Transcript } from "@scarlet/timeline";
import { syncRate } from "./audio-sync.js";
import { createScarletMcpServer, type ScarletMcpContext } from "./server.js";
import { makeState, startMockServer, type MockServer } from "./mock-server.js";

function envelope(seed: number, length: number) {
  return Array.from({ length }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  });
}

const textOf = (r: CallToolResult) => r.content.filter(c => c.type === "text").map(c => (c as { text: string }).text).join("\n");
const jsonPart = (r: CallToolResult, key: string) => {
  const part = r.content.find(c => c.type === "text" && (c as { text: string }).text.includes(`"${key}"`)) as { text: string } | undefined;
  if (!part) throw new Error(`No JSON part containing "${key}" in: ${textOf(r)}`);
  return JSON.parse(part.text);
};
const reply = (res: Parameters<NonNullable<MockServer["state"]["extra"]>>[1], body: unknown, status = 200) => {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  return true;
};

describe("multi-cam MCP tools (timeline_sync_multicam, multicam_analyze, timeline_switch_cameras)", () => {
  let mock: MockServer;

  async function connect(ctx: Partial<ScarletMcpContext> = {}) {
    const server = createScarletMcpServer(new ScarletClient({ baseUrl: mock.url, token: "tok" }), {
      projectId: "prj_test", agent: "claude", author: { type: "agent", id: "claude", name: "claude", model: "opus" }, ...ctx,
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const c = new Client({ name: "test", version: "0" });
    await c.connect(b);
    return c;
  }

  const call = async (c: Client, name: string, args: Record<string, unknown> = {}) =>
    await c.callTool({ name, arguments: args }) as CallToolResult;
  const ok = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
    const r = await call(c, name, args);
    expect(r.isError, textOf(r)).toBeFalsy();
    return r;
  };

  // Build synthetic 120 s signals:
  // - hostSig: active speech signal on Host mic (0..120 s)
  // - guestSig: independent signal on Guest mic (0..120 s)
  // - wideRoom: hears BOTH hostSig + guestSig (acts as hub for transitive sync!)
  // - camHost: started 2.0 s AFTER wideRoom, constant offset, hears room
  // - camGuest: started 1.5 s AFTER wideRoom with +30 ms/min steady clock drift (rate = 1.0005)
  const N = 120 * syncRate;
  const hostRaw = envelope(11, N);
  const guestRaw = envelope(29, N);
  const wideRoom = Array.from({ length: N }, (_, i) => {
    const sec = i / syncRate;
    const hostOn = Math.floor(sec / 10) % 2 === 0;
    return hostOn ? hostRaw[i]! * 0.7 : guestRaw[i]! * 0.7;
  });
  // micHost hears ONLY host segments (quiet during guest segments); shares audio with wideRoom.
  const micHost = Array.from({ length: N }, (_, i) => {
    const sec = i / syncRate;
    return Math.floor(sec / 10) % 2 === 0 ? hostRaw[i]! : 0.001;
  });
  // micGuest started 1.0 s after wideRoom and hears ONLY guest segments (no shared audio with micHost, ONLY with wideRoom!).
  const micGuestLen = 119 * syncRate;
  const micGuest = Array.from({ length: micGuestLen }, (_, i) => {
    const refIdx = i + 1 * syncRate;
    const sec = refIdx / syncRate;
    return Math.floor(sec / 10) % 2 === 1 ? guestRaw[refIdx]! : 0.001;
  });
  // camHost started 2.0 s after wideRoom.
  const camHostLen = 118 * syncRate;
  const camHost = Array.from({ length: camHostLen }, (_, i) => wideRoom[i + 2 * syncRate]! * 0.5);
  // camGuest started 1.5 s after wideRoom with steady clock drift (rate = 1.0005).
  const driftRate = 1.0005;
  const camGuestLen = 115 * syncRate;
  const camGuest = Array.from({ length: camGuestLen }, (_, i) => wideRoom[Math.round(i * driftRate) + Math.round(1.5 * syncRate)]! * 0.45);

  const signals: Record<string, number[]> = {
    cam_wide: wideRoom,
    cam_host: camHost,
    cam_guest: camGuest,
    mic_host: micHost,
    mic_guest: micGuest,
  };

  let saveCount = 0;

  beforeAll(async () => {
    mock = await startMockServer(makeState({}));
  });
  afterAll(() => mock.close());

  beforeEach(() => {
    saveCount = 0;
    mock.requests.length = 0;
    mock.state.timeline = null;
    mock.state.project.media = [
      { id: "cam_wide", kind: "video", name: "Wide.mp4", path: "Wide.mp4", duration: 120, width: 1920, height: 1080, fps: 30, hasAudio: true },
      { id: "cam_host", kind: "video", name: "Host.mp4", path: "Host.mp4", duration: 118, width: 1920, height: 1080, fps: 30, hasAudio: true },
      { id: "cam_guest", kind: "video", name: "Guest.mp4", path: "Guest.mp4", duration: 115, width: 1920, height: 1080, fps: 30, hasAudio: true },
      { id: "cam_silent", kind: "video", name: "Overhead.mp4", path: "Overhead.mp4", duration: 100, width: 1920, height: 1080, fps: 30, hasAudio: false },
      { id: "mic_host", kind: "audio", name: "HostMic.wav", path: "HostMic.wav", duration: 120, hasAudio: true },
      { id: "mic_guest", kind: "audio", name: "GuestMic.wav", path: "GuestMic.wav", duration: 119, hasAudio: true },
    ];
    mock.state.waveform = (mediaId, from, to, points) => {
      const src = signals[mediaId] ?? [];
      const start = Math.round(from * syncRate);
      return { mediaId, from, to, peaks: src.slice(start, start + points) };
    };
    const hostWords = Array.from({ length: 40 }, (_, i) => {
      const block = Math.floor(i / 10);
      const t = block * 20 + 1 + (i % 10) * 0.7;
      return { text: `host${i}`, start: t, end: t + 0.4, speaker: "Speaker 1" };
    });
    const guestWords = Array.from({ length: 40 }, (_, i) => {
      const block = Math.floor(i / 10);
      const t = block * 20 + 10 + (i % 10) * 0.7; // mic_guest starts at ref 1.0 s -> source t is 1 s earlier
      return { text: `guest${i}`, start: t, end: t + 0.4, speaker: "Speaker 2" };
    });
    mock.state.transcripts = {
      mic_host: { id: "t_h", mediaId: "mic_host", segments: [{ id: "s_h", start: 0, end: 120, text: "host", words: hostWords }] } as Transcript,
      mic_guest: { id: "t_g", mediaId: "mic_guest", segments: [{ id: "s_g", start: 0, end: 119, text: "guest", words: guestWords }] } as Transcript,
    };

    // Mock server applying proposed changes onto `mock.state.timeline` so multi-step sync -> analyze -> switch works end-to-end.
    mock.state.extra = (req, res) => {
      if (req.method === "POST" && req.path === "/projects/prj_test/changes") {
        const body = req.body as { timeline?: Timeline; ops?: Parameters<typeof applyOps>[1]; description: string; reason?: string; batchTitle?: string; timelineEdits?: unknown };
        const next: Timeline = body.timeline
          ? { ...body.timeline, version: `v_${++saveCount}` }
          : { ...applyOps(mock.state.timeline!, body.ops!), version: `v_${++saveCount}` };
        mock.state.timeline = next;
        mock.state.project.head = next.version;
        return reply(res, {
          change: {
            id: `chg_${saveCount}`, projectId: "prj_test", fromVersion: body.timeline ? null : `v_${saveCount - 1}`,
            toVersion: next.version, description: body.description, reason: body.reason, batchTitle: body.batchTitle,
            timelineEdits: body.timelineEdits, author: { type: "agent", name: "mock" }, noteIds: [], ranges: [], state: "approved", renders: [],
          },
          timeline: next,
        });
      }
      if (req.method === "GET" && req.path.endsWith("/faces")) {
        const id = req.path.split("/").at(-2)!;
        if (id === "cam_wide") {
          return reply(res, {
            mediaId: id, from: 0, to: 120, readSeconds: 120, done: true,
            tracks: [
              { track: 1, start: 0, end: 120, seconds: 120, box: [0.16, 0.24, 0.30, 0.50], eyes: [0.23, 0.35], confidence: 0.93 },
              { track: 2, start: 0, end: 120, seconds: 120, box: [0.70, 0.24, 0.84, 0.50], eyes: [0.77, 0.35], confidence: 0.92 },
            ],
            spans: [{ track: 1, start: 0, end: 120, yaw: 15 }, { track: 2, start: 0, end: 120, yaw: -15 }],
          });
        }
        return reply(res, {
          mediaId: id, from: 0, to: 115, readSeconds: 115, done: true,
          tracks: [{ track: 1, start: 0, end: 115, seconds: 115, box: [0.36, 0.18, 0.64, 0.60], eyes: [0.50, 0.35], confidence: 0.95 }],
          spans: [{ track: 1, start: 0, end: 115, yaw: 0 }],
        });
      }
      if (req.method === "POST" && req.path.endsWith("/mouth-activity")) {
        const id = req.path.split("/").at(-2)!;
        const stretches = (req.body as { stretches: Array<{ from: number; to: number }> }).stretches;
        const sr = 5;
        // Build mouth series matching Host (even 10 s blocks on ref clock) or Guest (odd 10 s blocks).
        const valuesFor = (offset: number, speed: number, isHost: boolean) => stretches.map(s => {
          const count = Math.max(1, Math.round((s.to - s.from) * sr));
          return {
            from: s.from,
            to: s.to,
            values: Array.from({ length: count }, (_, i) => {
              const srcSec = s.from + (i + 0.5) / sr;
              const refSec = offset + srcSec / speed;
              const hostTurn = Math.floor(refSec / 10) % 2 === 0;
              return (isHost ? hostTurn : !hostTurn) ? 9.2 : 1.0;
            }),
          };
        });
        if (id === "cam_wide") {
          return reply(res, {
            mediaId: id, sampleRate: sr, done: true,
            faces: [
              { track: 1, box: [0.16, 0.24, 0.30, 0.50], mouth: [0.18, 0.40, 0.28, 0.52], seconds: 120, confidence: 0.93, stretches: valuesFor(0, 1, true) },
              { track: 2, box: [0.70, 0.24, 0.84, 0.50], mouth: [0.72, 0.40, 0.82, 0.52], seconds: 120, confidence: 0.92, stretches: valuesFor(0, 1, false) },
            ],
          });
        }
        if (id === "cam_host") {
          return reply(res, {
            mediaId: id, sampleRate: sr, done: true,
            faces: [{ track: 1, box: [0.36, 0.18, 0.64, 0.60], mouth: [0.40, 0.44, 0.60, 0.62], seconds: 118, confidence: 0.95, stretches: valuesFor(2, 1, true) }],
          });
        }
        return reply(res, {
          mediaId: id, sampleRate: sr, done: true,
          faces: [{ track: 1, box: [0.36, 0.18, 0.64, 0.60], mouth: [0.40, 0.44, 0.60, 0.62], seconds: 115, confidence: 0.94, stretches: valuesFor(1.5, 1 / driftRate, false) }],
        });
      }
      return false;
    };
  });

  afterEach(() => { mock.state.extra = undefined; });

  it("syncs 3 cameras (with drift) + 2 isolated mics (with transitive hub fallback), analyzes speaker-to-camera mapping, and switches angles across dialogue cuts", async () => {
    const c = await connect({ taskId: "tsk_mc" });
    try {
      // 1. Sync all 3 cameras + 2 isolated mics in one call, using mic_host as reference
      //    (mic_guest shares NO sound with mic_host, so it must sync transitively via cam_wide!).
      const syncRes = await ok(c, "timeline_sync_multicam", {
        intent: "requested",
        referenceId: "mic_host",
        cameras: [
          { mediaId: "cam_wide", name: "Wide" },
          { mediaId: "cam_host", name: "Host" },
          { mediaId: "cam_guest", name: "Guest" },
        ],
        audio: [
          { mediaId: "mic_host", name: "Host mic" },
          { mediaId: "mic_guest", name: "Guest mic" },
        ],
        description: "Sync the 3 cameras and 2 microphones",
        reason: "Line up all angles and clean mics before switching.",
      });

      const report = jsonPart(syncRes, "measurements");
      expect(report.measurements.cam_wide).toMatchObject({ kind: "constant", offset: 0 });
      expect(report.measurements.cam_host).toMatchObject({ kind: "constant", offset: 2 });
      expect(report.measurements.cam_guest.kind).toBe("drift");
      expect(report.measurements.cam_guest.offset).toBeCloseTo(1.5, 1);
      expect(report.measurements.cam_guest.speed).toBeCloseTo(1 / driftRate, 4);
      // mic_guest synced transitively via cam_wide at offset 1.0 s!
      expect(report.measurements.mic_guest).toMatchObject({ kind: "constant", offset: 1, syncedVia: "cam_wide" });
      expect(report.sync.summary).toContain("placed in line throughout");

      // 2. Analyze the synced timeline: match speakers to cameras.
      const analyzeRes = await ok(c, "multicam_analyze", {});
      const analysis = jsonPart(analyzeRes, "cameras");
      expect(analysis.cameras).toHaveLength(3);
      const wideCam = analysis.cameras.find((x: { mediaId: string }) => x.mediaId === "cam_wide");
      const hostCam = analysis.cameras.find((x: { mediaId: string }) => x.mediaId === "cam_host");
      const guestCam = analysis.cameras.find((x: { mediaId: string }) => x.mediaId === "cam_guest");
      expect(wideCam.prominentFaceCount).toBe(2);
      expect(hostCam.prominentFaceCount).toBe(1);
      expect(hostCam.speakerEvidence[0]).toMatchObject({ speaker: "Host mic", strength: "high" });
      expect(guestCam.prominentFaceCount).toBe(1);
      expect(guestCam.speakerEvidence[0]).toMatchObject({ speaker: "Guest mic", strength: "high" });
      expect(analysis.sync.summary).toContain("placed in line throughout");

      // 3. Simulate a dialogue ripple cut across all tracks (removing 14..16 s).
      mock.state.timeline = { ...applyOps(mock.state.timeline!, [{ op: "rippleDelete", start: 14, end: 16 }]), version: "v_cut" };
      await ok(c, "timeline_get");

      // 4. Switch camera angles cleanly over the post-cut timeline.
      const switchRes = await ok(c, "timeline_switch_cameras", {
        intent: "requested",
        switches: [
          { from: 5, to: 10, mediaId: "cam_host", label: "Host", reason: "Host introduces the topic." },
          { from: 10, to: 20, mediaId: "cam_guest", label: "Guest", reason: "Guest replies." },
        ],
        description: "Cut between Wide, Host, and Guest",
        reason: "Follow each speaker on their close-up.",
      });

      const switchReport = jsonPart(switchRes, "switchesApplied");
      expect(switchReport).toMatchObject({ programTrackId: "v1", switchesApplied: 2, detachedAudio: [] });
      const v1 = mock.state.timeline!.tracks.find(t => t.id === "v1")!.clips as MediaClip[];
      // Guest range [10..20] spans the dialogue cut at 14 s -> produces 2 synced clips on v1!
      const guestClips = v1.filter(cl => cl.mediaId === "cam_guest");
      expect(guestClips).toHaveLength(2);
      expect(guestClips[0]!.timelineIn).toBeCloseTo(10, 3);
      expect(clipEnd(guestClips[0]!)).toBeCloseTo(14, 3);
      expect(guestClips[1]!.timelineIn).toBeCloseTo(14, 3);
      expect(clipEnd(guestClips[1]!)).toBeCloseTo(20, 3);
      // Sync verification after switching + dialogue cuts stays 100% clean!
      const recheck = jsonPart(await ok(c, "multicam_analyze", { includeMouthActivity: false }), "sync");
      expect(recheck.sync.pairs.every((p: { outOfLine: unknown[] }) => p.outOfLine.length === 0)).toBe(true);

      // 5. A dialogue cut through a picture held on one angle leaves nothing out of line either.
      const angle = mock.state.timeline!.tracks.find(t => t.id !== "v1" && t.clips.some(cl => cl.kind === "media" && cl.mediaId === "cam_host"))!;
      const playing = angle.clips.find(cl => cl.timelineIn <= 60 && clipEnd(cl) >= 70)!;
      mock.state.timeline = { ...applyOps(mock.state.timeline!, [
        { op: "splitClip", clipId: playing.id, at: 60, newClipId: "held" }, { op: "splitClip", clipId: "held", at: 70, newClipId: "on" },
        { op: "updateClip", clipId: "held", patch: { freezeFrame: true } }, { op: "rippleDelete", start: 63, end: 65 },
      ]), version: "v_held" };
      const held = jsonPart(await ok(c, "multicam_analyze", { version: "v_held", includeMouthActivity: false }), "sync");
      expect(held.sync.pairs.flatMap((p: { outOfLine: unknown[] }) => p.outOfLine)).toEqual([]);
    } finally {
      await c.close();
    }
  });

  it("keeps a microphone in step with the drifting room camera it was matched through", async () => {
    // Four minutes in turns of ten seconds. The host's mic and the guest's share no sound; the room camera hears both.
    const talk = envelope(11, 240 * syncRate);
    const hostTurn = (i: number) => Math.floor(i / (10 * syncRate)) % 2 === 0;
    // The camera started 3 s after the host's mic, and its clock drifts from it by 48 ms a minute.
    const onHostClock = (i: number) => Math.round(i * 1.0008) + 3 * syncRate;
    const guestHeard = (i: number) => hostTurn(onHostClock(i)) ? 0.001 : talk[onHostClock(i)]!;
    const recordings: Record<string, number[]> = {
      mic_host: talk.map((level, i) => hostTurn(i) ? level : 0.001),
      cam_room: Array.from({ length: 236 * syncRate }, (_, i) => talk[onHostClock(i)]! * 0.7),
      // The guest's mic started 2 s after the camera and runs on its clock. The backup, 1 s after it, loses 30 ms a minute on that clock.
      mic_guest: Array.from({ length: 234 * syncRate }, (_, i) => guestHeard(i + 2 * syncRate)),
      mic_backup: Array.from({ length: 234 * syncRate }, (_, i) => guestHeard(Math.round(i * 0.9995) + syncRate)),
    };
    mock.state.project.media = Object.entries(recordings).map(([id, levels]) => ({
      id, kind: id === "cam_room" ? "video" : "audio", name: id, path: id, duration: levels.length / syncRate, hasAudio: true,
    }));
    mock.state.waveform = (mediaId, from, to, points) => {
      const start = Math.round(from * syncRate);
      return { mediaId, from, to, peaks: recordings[mediaId]!.slice(start, start + points) };
    };
    const c = await connect({ taskId: "tsk_drift" });
    try {
      // The camera's clock as Scarlet measures it, and as the model gives it from audio_sync.
      for (const given of [{}, { offset: 3, speed: 0.9992 }]) {
        const { measurements } = jsonPart(await ok(c, "timeline_sync_multicam", {
          intent: "requested",
          referenceId: "mic_host",
          cameras: [{ mediaId: "cam_room", ...given }],
          audio: [{ mediaId: "mic_host" }, { mediaId: "mic_guest" }, { mediaId: "mic_backup" }],
          description: "Sync the room camera and the microphones",
          reason: "Line up the talk before cutting it.",
        }), "measurements");
        expect(measurements.cam_room.speed).toBeCloseTo(1 / 1.0008, 4);
        expect(measurements.mic_guest).toMatchObject({ kind: "drift", speed: measurements.cam_room.speed, syncedVia: "cam_room" });
        // The passages its match with the camera rests on, as for a microphone in step with every clock.
        expect(measurements.mic_guest.matchedWindows).toBeGreaterThanOrEqual(2);
        // How far each drifts is against the host's mic, the clock they are all placed on.
        expect(Math.abs(measurements.mic_guest.msPerMinute - 48)).toBeLessThan(3);
        expect(measurements.mic_backup).toMatchObject({ kind: "drift", syncedVia: "cam_room" });
        expect(Math.abs(measurements.mic_backup.msPerMinute - 18)).toBeLessThan(3);

        // 200 s in, each microphone plays the moment the camera shows.
        const playing = (mediaId: string) => sourceAt(mock.state.timeline!.tracks.flatMap(t => t.clips as MediaClip[]).find(cl => cl.mediaId === mediaId)!, 200);
        expect(Math.abs(playing("mic_guest") + 2 - playing("cam_room"))).toBeLessThan(0.03);
        expect(Math.abs(playing("mic_backup") * 0.9995 + 1 - playing("cam_room"))).toBeLessThan(0.03);
      }
    } finally {
      await c.close();
    }
  });

  it("keeps a measured camera in step with a reference that was given an offset of its own", async () => {
    const c = await connect({ taskId: "tsk_given" });
    try {
      // The microphone hears the whole room. The guest's camera started with it and lost a second of its recording 45 s in.
      const { waveform } = mock.state, heard: Record<string, number[]> = { mic_host: wideRoom,
        cam_guest: Array.from({ length: 115 * syncRate }, (_, i) => wideRoom[i + (i < 45 * syncRate ? 0 : syncRate)]! * 0.45) };
      mock.state.waveform = (mediaId, from, to, points) => {
        const start = Math.round(from * syncRate);
        return heard[mediaId] ? { mediaId, from, to, peaks: heard[mediaId]!.slice(start, start + points) } : waveform!(mediaId, from, to, points);
      };
      // Times counted from the overhead camera, which started 3 s before the microphone the rest are measured against.
      for (const speed of [undefined, 0.9992]) {
        const { referenceId, measurements } = jsonPart(await ok(c, "timeline_sync_multicam", {
          intent: "requested",
          cameras: [{ mediaId: "cam_silent", offset: 0 }, { mediaId: "cam_host" }, { mediaId: "cam_guest" }],
          audio: [{ mediaId: "mic_host", offset: 3, ...(speed && { speed }) }],
          description: "Sync the cameras and the microphone",
          reason: "Line up the talk before cutting it.",
        }), "measurements");
        expect(referenceId).toBe("mic_host");
        expect(measurements.mic_host).toEqual({ kind: "explicit", offset: 3, speed: speed ?? 1 });
        const playing = (mediaId: string, at: number) =>
          sourceAt(mock.state.timeline!.tracks.flatMap(t => t.clips as MediaClip[]).find(cl => cl.mediaId === mediaId && cl.timelineIn <= at && at < clipEnd(cl))!, at);
        // The host's camera started 2 s after the microphone.
        expect(Math.abs(playing("cam_host", 90) + 2 - playing("mic_host", 90))).toBeLessThan(0.03);
        expect(measurements.cam_guest.kind).toBe("steps");
        expect(Math.abs(playing("cam_guest", 20) - playing("mic_host", 20))).toBeLessThan(0.03);
        expect(Math.abs(playing("cam_guest", 100) + 1 - playing("mic_host", 100))).toBeLessThan(0.03);
      }
    } finally {
      await c.close();
    }
  });

  /** The camera and both microphones side by side for `seconds`, with the words each recording has. */
  function layTalk(seconds: number, words: Record<string, Array<{ text: string; start: number; end: number; speaker?: string }>>) {
    mock.state.project.media = mock.state.project.media.map(m => ({ ...m, duration: seconds }));
    mock.state.transcripts = Object.fromEntries(Object.entries(words).map(([mediaId, said]) =>
      [mediaId, { id: `t_${mediaId}`, mediaId, segments: [{ id: "s", start: 0, end: seconds, text: "", words: said }] } as Transcript]));
    const tl = emptyTimeline("prj_test");
    tl.version = "v_talk";
    tl.tracks[0]!.clips = [makeMediaClip("cam_wide", 0, seconds, 0, { volume: 0 })];
    tl.tracks[1]!.clips = [makeMediaClip("mic_host", 0, seconds, 0)];
    tl.tracks.push({ id: "a2", kind: "audio", name: "Guest mic", muted: false, hidden: false, clips: [makeMediaClip("mic_guest", 0, seconds, 0)] });
    mock.state.timeline = tl;
  }

  it.each([40_000, 9_000])("gives each stretch of crosstalk once, with the page of turns it falls in, in results of %i characters", async resultChars => {
    // A hundred exchanges of ten seconds. The guest starts each answer half a second before the host is done.
    const said = (text: string, from: number, count: number) => Array.from({ length: 100 }, (_, i) =>
      Array.from({ length: count }, (_, k) => ({ text, start: i * 10 + from + k / 2, end: i * 10 + from + (k + 1) / 2 }))).flat();
    layTalk(1000, { mic_host: said("question", 0, 12), mic_guest: said("answer", 5.5, 7) });
    mock.state.waveform = (mediaId, from, to, points) => ({ mediaId, from, to, peaks: Array(points).fill(0.001) });
    const c = await connect({ capabilities: { images: true, audio: false, files: false, plan: false, resultChars } });
    try {
      const turns: unknown[] = [], crosstalk: Array<{ from: number; to: number }> = [];
      let offset: number | undefined = 0;
      for (let page = 0; offset !== undefined && page < 50; page++) {
        const res = await ok(c, "multicam_analyze", { offset, includeMouthActivity: false });
        expect(textOf(res).length).toBeLessThanOrEqual(resultChars);
        const read = jsonPart(res, "turns");
        turns.push(...read.turns);
        crosstalk.push(...read.crosstalk);
        const next = /offset=(\d+)/.exec(read.next ?? "");
        offset = next ? Number(next[1]) : undefined;
      }
      expect(turns).toHaveLength(200);
      expect(crosstalk.map(x => x.from)).toEqual(Array.from({ length: 100 }, (_, i) => i * 10 + 5.5));
    } finally {
      await c.close();
    }
  });

  it("counts the crosstalk that a few long turns have no room for", async () => {
    // The transcript has four turns of 100 s with nobody talking over anybody. The microphones hear both people for a second in every three.
    layTalk(400, { mic_host: Array.from({ length: 800 }, (_, i) => ({ text: "word", start: i / 2, end: (i + 1) / 2, speaker: i % 400 < 200 ? "Host" : "Guest" })) });
    mock.state.waveform = (mediaId, from, to, points) => ({ mediaId, from, to, peaks: Array.from({ length: points }, (_, i) => (from + (i + .5) * (to - from) / points) % 3 < 1 ? 0.2 : 0.001) });
    const roomy = await connect(), tight = await connect({ capabilities: { images: true, audio: false, files: false, plan: false, resultChars: 9_000 } });
    try {
      const all = jsonPart(await ok(roomy, "multicam_analyze", { includeMouthActivity: false }), "turns");
      expect(all.turns).toHaveLength(4);
      expect(all.crosstalk).toHaveLength(134);
      expect(all.crosstalkMore).toBeUndefined();
      const res = await ok(tight, "multicam_analyze", { includeMouthActivity: false });
      expect(textOf(res).length).toBeLessThanOrEqual(9_000);
      const some = jsonPart(res, "turns");
      expect(some.crosstalk).toEqual(all.crosstalk.slice(0, 60));
      expect(some.crosstalkMore).toBe(74);
    } finally {
      await Promise.all([roomy.close(), tight.close()]);
    }
  });

  it("reports already-measured offsets when a silent camera needs an explicit offset, and accepts explicit offsets cleanly", async () => {
    const c = await connect({ taskId: "tsk_silent" });
    try {
      const failed = await call(c, "timeline_sync_multicam", {
        intent: "requested",
        referenceId: "cam_wide",
        cameras: [
          { mediaId: "cam_wide" },
          { mediaId: "cam_host" },
          { mediaId: "cam_silent" },
        ],
        description: "Sync cameras",
        reason: "Sync all angles.",
      });
      expect(failed.isError).toBe(true);
      expect(textOf(failed)).toContain("cam_silent");
      expect(textOf(failed)).toContain("cam_host: offset 2 s");

      // Providing the explicit offset for cam_silent succeeds immediately.
      const okRes = await ok(c, "timeline_sync_multicam", {
        intent: "requested",
        referenceId: "cam_wide",
        cameras: [
          { mediaId: "cam_wide" },
          { mediaId: "cam_host" },
          { mediaId: "cam_silent", offset: 5 },
        ],
        description: "Sync cameras including overhead",
        reason: "Use the editor's 5 s offset for the silent overhead camera.",
      });
      const report = jsonPart(okRes, "measurements");
      expect(report.measurements.cam_silent).toEqual({ kind: "explicit", offset: 5, speed: 1 });
    } finally {
      await c.close();
    }
  });

  it("preserves the hub's drift speed when syncing a constant-offset recording transitively", async () => {
    // ref_only hears host on [0, 80); drifting_hub hears host on [0, 80) and guest on [80, 120) with steady drift;
    // mic_guest_drifted hears guest on [80, 120) at a constant +1 s offset from drifting_hub (so it shares no audio with ref_only).
    const refOnly = Array.from({ length: N }, (_, i) => (i / syncRate < 80 ? hostRaw[i]! : 0.001));
    const room = Array.from({ length: N }, (_, i) => (i / syncRate < 80 ? hostRaw[i]! : guestRaw[i]!));
    const hubLen = 115 * syncRate;
    const driftingHub = Array.from({ length: hubLen }, (_, i) => room[Math.round(i * driftRate) + Math.round(1.5 * syncRate)]! * 0.5);
    const driftedMicLen = 112 * syncRate;
    const driftedMic = Array.from({ length: driftedMicLen }, (_, i) => {
      const refIdx = Math.round((i + 1 * syncRate) * driftRate) + Math.round(1.5 * syncRate);
      return refIdx / syncRate >= 80 ? guestRaw[refIdx]! : 0.001;
    });
    signals.ref_only = refOnly;
    signals.drifting_hub = driftingHub;
    signals.mic_guest_drifted = driftedMic;
    mock.state.project.media.push(
      { id: "ref_only", kind: "audio", name: "RefOnly.wav", path: "RefOnly.wav", duration: 120, hasAudio: true },
      { id: "drifting_hub", kind: "video", name: "DriftingHub.mp4", path: "DriftingHub.mp4", duration: 115, width: 1920, height: 1080, fps: 30, hasAudio: true },
      { id: "mic_guest_drifted", kind: "audio", name: "GuestMicDrifted.wav", path: "GuestMicDrifted.wav", duration: 112, hasAudio: true },
    );
    const c = await connect({ taskId: "tsk_mc_drift" });
    try {
      const res = await ok(c, "timeline_sync_multicam", {
        intent: "requested",
        referenceId: "ref_only",
        cameras: [{ mediaId: "drifting_hub", name: "Hub" }],
        audio: [
          { mediaId: "ref_only", name: "Ref" },
          { mediaId: "mic_guest_drifted", name: "Guest mic drifted" },
        ],
        description: "Sync through drifting hub camera",
        reason: "Verify transitive constant-offset sync inherits the hub's drift speed.",
      });
      const report = jsonPart(res, "measurements");
      expect(report.measurements.drifting_hub.kind).toBe("drift");
      expect(report.measurements.drifting_hub.speed).not.toBe(1);
      expect(report.measurements.mic_guest_drifted).toMatchObject({ kind: "drift", syncedVia: "drifting_hub" });
      expect(report.measurements.mic_guest_drifted.speed).toBe(report.measurements.drifting_hub.speed);
      expect(report.measurements.mic_guest_drifted.speed).toBeCloseTo(1 / driftRate, 3);
      expect(report.measurements.mic_guest_drifted.offset).toBeCloseTo(1.5 + 1.0 * driftRate, 1);
      expect(report.measurements.mic_guest_drifted.msPerMinute).toBeCloseTo(report.measurements.drifting_hub.msPerMinute, 0);
      expect(report.sync.summary).toContain("placed in line throughout");
    } finally {
      delete signals.ref_only;
      delete signals.drifting_hub;
      delete signals.mic_guest_drifted;
      await c.close();
    }
  });

  it("shows a camera from the lower half of a vertical video full frame once it is switched to", async () => {
    const c = await connect({ taskId: "tsk_vertical" });
    const { settings } = mock.state.project;
    try {
      mock.state.project.settings = { ...settings, width: 1080, height: 1920, aspect: "9:16" };
      await ok(c, "timeline_sync_multicam", { intent: "requested", cameras: [{ mediaId: "cam_wide", offset: 0 }, { mediaId: "cam_host", offset: 0 }],
        description: "Sync cameras", reason: "Both cameras were rolling." });
      const angle = mock.state.timeline!.tracks.find(t => t.id === "mc_2")!.clips[0] as MediaClip;
      angle.effects = [{ type: "color", params: { saturation: 1.3 }, enabled: true }];
      angle.transform = { x: 0, y: 0.25, scale: 1.6, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 };
      const switched = await ok(c, "timeline_switch_cameras", { intent: "requested", switches: [{ from: 10, to: 20, mediaId: "cam_host" }], reason: "The host answers." });
      const shown = mock.state.timeline!.tracks.find(t => t.id === "v1")!.clips[1] as MediaClip;
      expect(shown).toMatchObject({ mediaId: "cam_host", timelineIn: 10, effects: angle.effects });
      expect(shown).not.toHaveProperty("transform");
      const report = jsonPart(switched, "switchesApplied");
      expect(report.framingLeftOff).toEqual([{ mediaId: "cam_host", clipIds: [shown.id], framing: { transform: { y: 0.25, scale: 1.6 } } }]);
      expect(report.framingLeftOffNext).toContain("updateClip");
      expect(Object.keys(report).filter(key => key.startsWith("color"))).toEqual([]);
    } finally {
      mock.state.project.settings = settings;
      await c.close();
    }
  });

  it("starts and ends a switch inside the marked stretch, on a cut there and not on one just outside it", async () => {
    const c = await connect({ taskId: "tsk_sync" });
    await ok(c, "timeline_sync_multicam", { intent: "requested", cameras: [{ mediaId: "cam_wide", offset: 0 }, { mediaId: "cam_host", offset: 0 }],
      description: "Sync cameras", reason: "Both cameras were rolling." });
    await c.close();
    const tight = applyOps(mock.state.timeline!, [{ op: "rippleDelete", start: 20, end: 23 }, { op: "rippleDelete", start: 30, end: 33 }]);
    const marked = async (time: number, end: number, from = 20.07, to = 29.93) => {
      mock.state.timeline = tight;
      const task = Task.parse({ id: "tsk_marked", state: "running", projectId: "prj_test", agent: "claude", hostId: "host_a", kind: "edit",
        createdBy: { type: "human", name: "Editor" }, instruction: "Show the host here", context: { version: tight.version, time, end } });
      const run = await connect({ taskId: task.id, task });
      try {
        await ok(run, "timeline_switch_cameras", { intent: "requested", switches: [{ from, to, mediaId: "cam_host" }], reason: "The host answers." });
        const program = mock.state.timeline!.tracks.find(t => t.id === "v1")!.clips as MediaClip[];
        return program.filter(clip => clip.mediaId === "cam_host").map(clip => [clip.timelineIn, clipEnd(clip)].map(t => Math.round(t * 30)));
      } finally {
        await run.close();
      }
    };
    expect(await marked(20.067, 29.933)).toEqual([[602, 898]]);
    expect(await marked(20, 30)).toEqual([[600, 900]]);
    // Words chosen in the transcript start and end between two frames.
    expect(await marked(12.0137, 18.0211, 12.01, 18.02)).toEqual([[361, 540]]);
  });

  it("says when a camera came back without the color its clips on the program track have, and nothing new otherwise", async () => {
    const c = await connect({ taskId: "tsk_color" });
    try {
      await ok(c, "timeline_sync_multicam", { intent: "requested", cameras: [{ mediaId: "cam_wide", offset: 0 }, { mediaId: "cam_host", offset: 0 }],
        description: "Sync cameras", reason: "Both cameras were rolling." });
      const switchTo = async (mediaId: string) =>
        jsonPart(await ok(c, "timeline_switch_cameras", { intent: "requested", switches: [{ from: 10, to: 20, mediaId }], reason: "The room listens." }), "switchesApplied");
      const program = () => mock.state.timeline!.tracks.find(t => t.id === "v1")!.clips as MediaClip[];
      const effects = [{ type: "color", params: { saturation: 0.4 }, enabled: true }];
      program()[0]!.effects = effects;
      expect(Object.keys(await switchTo("cam_host"))).toEqual(["programTrackId", "switchesApplied", "clipsAdded", "camerasUsed", "snapped", "detachedAudio", "hiddenAngleTracks"]);
      const back = await switchTo("cam_wide");
      expect(back.colorLeftOff).toEqual([{ mediaId: "cam_wide", clipIds: [program()[1]!.id], effects: [{ type: "color", params: { saturation: 0.4 } }] }]);
      expect(back.colorLeftOffNext).toContain("updateClip");
      expect(program().map(clip => clip.effects.length)).toEqual([1, 0, 1]);
    } finally {
      await c.close();
    }
  });
});
