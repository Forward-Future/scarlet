import { describe, expect, it } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, makeTrack } from "./builders.js";
import { exactRate, handoffLosses, type HandoffSource } from "./handoff.js";
import { toPremiereXml } from "./premiere.js";
import { clipEnd } from "./time.js";

function setup(fps = 30, camera: Partial<HandoffSource> = {}) {
  const project = createProject("One < Two & More", { fps });
  project.media = [{ id: "cam", kind: "video", path: "cam.mov", name: "Camera", hasAudio: true }];
  const timeline = emptyTimeline(project.id);
  const source: HandoffSource = {
    url: "file:///Media/A%20%26%20B.mov", fileName: "A & B.mov", duration: 3600, hasAudio: true,
    hasVideo: true, audioChannels: 2, rate: exactRate(fps).rate, ...camera,
  };
  const sources = new Map([["cam", source]]);
  const render = () => toPremiereXml(project, timeline, sources);
  return { project, timeline, render, sources, picture: timeline.tracks[0]!.clips, dialogue: timeline.tracks[1]!.clips };
}

function items(xml: string) {
  return [...xml.matchAll(/<clipitem id="([^"]+)"[^>]*>([\s\S]*?)<\/clipitem>/g)].map(([, id, body]) => {
    const range = /<start>(\d+)<\/start><end>(\d+)<\/end><in>(\d+)<\/in><out>(\d+)<\/out>/.exec(body!)!;
    return {
      id, body, range: range.slice(1).map(Number),
      links: [...body!.matchAll(/<linkclipref>([^<]+)<\/linkclipref>/g)].map(m => m[1]),
      channel: Number(/<sourcetrack>.*?<trackindex>(\d+)<\/trackindex>/.exec(body!)?.[1] ?? 0),
    };
  });
}

/** Each sound track: what marks it, the output it plays to, and the channel type of each of its clips. */
function audioTracks(xml: string) {
  return [...xml.matchAll(/<track([^>]*)>([\s\S]*?)<\/track>/g)].filter(([, , body]) => body!.includes("<sourcetrack>")).map(([, attributes, body]) => ({
    attributes: attributes!.trim(), output: Number(/<outputchannelindex>(\d)<\/outputchannelindex>$/.exec(body!)?.[1]) || undefined,
    clips: [...body!.matchAll(/<clipitem id="[^"]+"(?: premiereChannelType="(\w+)")?>/g)].map(m => m[1]),
  }));
}

describe("Premiere linked timelines", () => {
  it("keeps repeated trimmed takes linked to just their own stereo audio with a separate camera clock", () => {
    const rate = exactRate(29.97).rate;
    const { render, picture } = setup(29.97, { timecode: { frames: 107892, rate, dropFrame: true } });
    picture.push(makeMediaClip("cam", 4.004, 6.006, 0), makeMediaClip("cam", 4.004, 5.005, 3.003));
    const xml = render(), rows = items(xml);
    expect(xml).toContain("<xmeml version=\"5\">");
    expect(xml).toContain("One &lt; Two &amp; More");
    expect(xml).toContain("A &amp; B.mov");
    for (const side of [0, 1]) expect(xml).toContain(`currentExplodedTrackIndex="${side}" totalExplodedTrackCount="2" premiereTrackType="Stereo"`);
    expect(xml.match(/<pathurl>/g)).toHaveLength(1);
    expect(xml.match(/<file id="file-1"/g)).toHaveLength(6);
    expect(xml).toContain("<frame>107892</frame><displayformat>DF</displayformat>");
    expect(rows.map(r => r.channel)).toEqual([0, 0, 1, 1, 2, 2]);
    for (const i of [0, 1]) {
      const group = [rows[i]!, rows[i + 2]!, rows[i + 4]!];
      for (const row of group) {
        expect(row.links).toEqual(group.map(v => v.id));
        expect(row.range).toEqual(i ? [90, 120, 120, 150] : [0, 60, 120, 180]);
        expect(row.body!.match(/<groupindex>1<\/groupindex>/g)).toHaveLength(2);
        expect(row.body!.match(/<clipindex>(\d+)<\/clipindex>/g)).toEqual(Array(3).fill("<clipindex>" + (i + 1) + "</clipindex>"));
      }
    }
  });

  it("uses absolute cut boundaries over hundreds of cuts at mixed rates without accumulating drift", () => {
    const { render, picture } = setup(23.976, { rate: exactRate(59.94).rate, audioChannels: 1 });
    let cursor = 0;
    for (let i = 0; i < 200; i++) {
      const shot = makeMediaClip("cam", i * 2, i * 2 + 1.021, cursor);
      picture.push(shot);
      cursor = clipEnd(shot);
    }
    const rows = items(render());
    expect(rows).toHaveLength(400);
    for (let i = 0; i < 200; i++) {
      const video = rows[i]!, audio = rows[200 + i]!;
      expect(video.range).toEqual(audio.range);
      expect(video.links).toEqual([video.id, audio.id]);
      expect(video.range[0]).toBe(i ? rows[i - 1]!.range[1] : 0);
      expect(video.range[2]).toBe(Math.round(i * 2 * 60000 / 1001));
    }
    expect(rows[199]!.range[1]).toBe(Math.round(cursor * 24000 / 1001));
  });

  it("links detached dialogue with real handles but never forces separately timed sound into sync", () => {
    const { render, picture, dialogue } = setup(30, { audioChannels: 1 });
    picture.push(makeMediaClip("cam", 5, 9, 3, { id: "first", volume: 0 }), makeMediaClip("cam", 12, 14, 7, { id: "second", volume: 0 }));
    dialogue.push(makeMediaClip("cam", 4.9, 9.1, 2.9, { id: "first_audio", audioFadeOut: 0.2 }),
      makeMediaClip("cam", 12.5, 14.5, 7, { id: "second_audio" }));
    const [v1, v2, a1, a2] = items(render());
    expect(v1!.links).toEqual([v1!.id, a1!.id]);
    expect(a1!.links).toEqual(v1!.links);
    expect(a1!.range).toEqual([87, 213, 147, 273]);
    expect(v2!.links).toEqual([]);
    expect(a2!.links).toEqual([]);
    expect(a2!.range).toEqual([210, 270, 375, 435]);
  });

  it("keeps source ranges inside the file and fades shorter than a frame at the edge", () => {
    const { render, picture } = setup(30, { duration: 10, audioChannels: 1 });
    picture.push(makeMediaClip("cam", 1.017, 10, 0.01, { audioFadeIn: 0.005, audioFadeOut: 0.005 }));
    const [v, a] = items(render());
    expect(v!.range).toEqual([0, 270, 30, 300]);
    expect(a!.range).toEqual(v!.range);
    expect(a!.body).toContain("<name>Level</name><keyframe><when>30</when><value>0</value>");
    expect(a!.body).toContain("<when>31</when><value>1</value>");
    expect(a!.body).toContain("<when>299</when><value>1</value>");
    expect(a!.body).toContain("<when>300</when><value>0</value>");
  });

  it("starts a hold near the end of a recording on its own frame, moving as far as it had by where it stops", () => {
    const { render, picture } = setup(30, { duration: 20, audioChannels: 1 });
    picture.push(makeMediaClip("cam", 19.5, 24.5, 3, { freezeFrame: true, keyframes: [
      { time: 0, transform: { scale: 1 }, ease: "linear" }, { time: 5, transform: { scale: 2 }, ease: "linear" }] }));
    const [held] = items(render());
    expect(held!.range).toEqual([90, 105, 585, 600]);
    const zoom = held!.body!.split("<parameterid>scale</parameterid>")[1]!.split("</parameter>")[0]!;
    expect([...zoom.matchAll(/<when>(\d+)<\/when><value>([^<]+)<\/value>/g)].map(m => m.slice(1).map(Number))).toEqual([[585, 100], [600, 110]]);
  });

  it("keeps the sound audible between overlapping fades on a trimmed take", () => {
    const { render, picture } = setup(30, { audioChannels: 1 });
    picture.push(makeMediaClip("cam", 5, 9, 0, { audioFadeIn: 4, audioFadeOut: 4 }));
    const [, audio] = items(render());
    expect(audio!.body).toContain("<when>150</when><value>0</value>");
    expect(audio!.body).toContain("<when>210</when><value>0.25</value>");
    expect(audio!.body).toContain("<when>270</when><value>0</value>");
    expect(audio!.body!.match(/<keyframe>/g)!.length).toBeLessThanOrEqual(17);
  });

  it("selects the actual source channels without creating sound for frozen, muted, silent or disabled pictures", () => {
    const { render, picture, timeline, sources } = setup(25, { audioStreams: 2, audioStreamChannels: [2, 1] });
    picture.push(makeMediaClip("cam", 0, 2, 0, { audioTrack: 9 }), makeMediaClip("cam", 2, 3, 2, { freezeFrame: true }),
      makeMediaClip("cam", 2, 3, 3, { volume: 0 }), makeMediaClip("cam", 2, 3, 4, { enabled: false }));
    timeline.tracks.push({ ...makeTrack("video", "B-roll"), muted: true, clips: [makeMediaClip("cam", 0, 2, 0)] });
    expect(items(render()).map(r => r.channel)).toEqual([0, 0, 0, 0, 3]);
    sources.get("cam")!.audioStreams = 0;
    expect(items(render()).map(r => r.channel)).toEqual([0, 0, 0, 0]);
  });

  it("marks the two channels of a stereo recording as one stereo track, also where a mono one shares it", () => {
    const { project, sources, render, picture } = setup();
    project.media.push({ id: "phone", kind: "video", path: "phone.mov", name: "Phone", hasAudio: true });
    sources.set("phone", { ...sources.get("cam")!, url: "file:///Media/phone.mov", fileName: "phone.mov", audioChannels: 1 });
    picture.push(makeMediaClip("cam", 0, 2, 0), makeMediaClip("phone", 0, 2, 2), makeMediaClip("cam", 4, 6, 4));
    const xml = render();
    expect(xml).toContain('<sequence id="sequence-1" explodedTracks="true">');
    expect(xml).toContain("<audio><numOutputChannels>2</numOutputChannels><format>");
    expect(audioTracks(xml)).toEqual([
      { attributes: 'currentExplodedTrackIndex="0" totalExplodedTrackCount="2" premiereTrackType="Stereo"', output: 1, clips: ["stereo", "mono", "stereo"] },
      { attributes: 'currentExplodedTrackIndex="1" totalExplodedTrackCount="2" premiereTrackType="Stereo"', output: 2, clips: ["stereo", "stereo"] },
    ]);
  });

  it("marks the finished mix as one stereo track, or as mono in a mono project", () => {
    const { project, sources, timeline, picture } = setup();
    picture.push(makeMediaClip("cam", 0, 2, 0), makeMediaClip("cam", 5, 7, 2));
    const mixed = (audioChannels: 1 | 2) => toPremiereXml(project, timeline, sources, undefined, undefined, {
      url: "file:///mix.wav", fileName: "Final mix.wav", hasVideo: false, hasAudio: true, audioChannels, audioRate: 48000, duration: 4 });
    expect(mixed(2)).toContain('<sequence id="sequence-1" explodedTracks="true">');
    expect(audioTracks(mixed(2))).toEqual([0, 1].map(half => ({
      attributes: `currentExplodedTrackIndex="${half}" totalExplodedTrackCount="2" premiereTrackType="Stereo"`, output: half + 1, clips: ["stereo", "stereo"] })));
    expect(audioTracks(mixed(1))).toEqual([{ attributes: "", output: undefined, clips: ["mono", "mono"] }]);
  });

  it("leaves two tracks as they were when they hold halves of different stereo pairs", () => {
    const { project, sources, render, picture } = setup(30, { audioStreams: 2, audioStreamChannels: [1, 2] });
    project.media[0]!.audioTrack = "all";
    project.media.push({ id: "phone", kind: "video", path: "phone.mov", name: "Phone", hasAudio: true });
    sources.set("phone", { ...sources.get("cam")!, url: "file:///Media/phone.mov", fileName: "phone.mov", audioStreams: 1, audioStreamChannels: [2] });
    picture.push(makeMediaClip("cam", 0, 2, 0));
    // On its own the pair sits on the second and third tracks, after the mono microphone.
    expect(audioTracks(render()).map(t => [t.output, t.clips])).toEqual([[undefined, ["mono"]], [1, ["stereo"]], [2, ["stereo"]]]);
    picture.push(makeMediaClip("phone", 0, 2, 2));
    expect(render()).toContain('<sequence id="sequence-1">');
    expect(audioTracks(render())).toEqual([
      { attributes: "", output: undefined, clips: ["mono", undefined] },
      { attributes: "", output: undefined, clips: [undefined, undefined] },
      { attributes: "", output: undefined, clips: [undefined] },
    ]);
  });

  it("bounds exceptionally wide channel layouts and tells the editor what the linked timeline includes", () => {
    const { picture, project, timeline, render, sources } = setup(25, { audioStreamChannels: [99999] });
    picture.push(makeMediaClip("cam", 0, 1, 0));
    expect(items(render())).toHaveLength(33);
    expect(handoffLosses(project, timeline, sources)).toContainEqual({ what: expect.stringContaining("first 32 selected audio channels") });
  });
});
