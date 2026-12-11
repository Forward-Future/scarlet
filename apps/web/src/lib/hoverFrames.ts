import { useEffect, useState } from "react";
import type { ProjectSummary } from "@scarlet/shared";
import { api, clientForDevice } from "./client";
import { takeStillTurn } from "../components/review/QueuedImg";
import { fetchFrame } from "../components/review/previewFrame";
import { interactiveFrameUrl } from "../components/review/thumbs";

/** How many frames a card shows, how long each stays, and how wide they are fetched. */
const FRAMES = 6;
const EVERY = 550;
const WIDTH = 480;
/** The pointer rests this long, in ms, before the frames are asked for: passing over a list of cards asks for none. */
const REST = 250;

const reduceMotion = typeof window !== "undefined" && window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : undefined;

/** Times spread through a video, a little in from each end, where its first and last seconds are often black. */
export function hoverTimes(duration: number, count = FRAMES) {
  if (!(duration > 0)) return [];
  return Array.from({ length: count }, (_, i) => duration * (0.08 + 0.84 * i / Math.max(1, count - 1)));
}

const sources = new Map<string, Promise<string[]>>();
/** The engine the frame URLs were read from. One back at another address has other URLs. */
let owner = api;

/** The frame URLs for a project's card: from the video its poster comes from, else its first video. */
function framesFor(projectId: string, posterMedia?: string, device?: string) {
  if (owner !== api) {
    owner = api;
    sources.clear();
  }
  const client = device ? clientForDevice(device) : api;
  const key = `${device ?? ""}/${projectId}/${posterMedia ?? ""}`;
  let urls = sources.get(key);
  if (!urls) {
    const read: Promise<string[]> = client.media(projectId).then(({ media }) => {
      const video = media.find(m => m.kind === "video" && m.id === posterMedia) ?? media.find(m => m.kind === "video");
      const found = video?.duration ? hoverTimes(video.duration).map(time => interactiveFrameUrl(client.frameUrl(video.id, time, WIDTH))!) : [];
      // A video still importing has no length yet: the next rest asks again, once it may have one.
      if (!found.length && sources.get(key) === read) sources.delete(key);
      return found;
    }).catch(() => {
      if (sources.get(key) === read) sources.delete(key);
      return [];
    });
    urls = read;
    sources.set(key, urls);
    if (sources.size > 128) sources.delete(sources.keys().next().value!);
  }
  return urls;
}

/**
 * While the pointer rests on a project's card, its picture flips through a few silent frames of the project's own
 * footage, in order, and goes back to its poster when the pointer leaves. A frame shows only once it has loaded. With
 * motion reduced, the poster stays.
 */
export function useHoverFrames(projectId: string, poster: ProjectSummary["poster"], hasVideo: boolean, device?: string) {
  const posterMedia = poster?.mediaId;
  const [hovering, setHovering] = useState(false);
  const [frame, setFrame] = useState<string>();
  useEffect(() => {
    if (!hovering || !hasVideo || reduceMotion?.matches) return;
    let live = true, timer = 0, shown = -1;
    const loaded: string[] = [];
    const controller = new AbortController();
    const turns: Array<() => void> = [];
    const rest = window.setTimeout(() => void framesFor(projectId, posterMedia, device).then(urls => {
      if (!live || !urls.length) return;
      urls.forEach((url, i) => {
        const release = takeStillTurn(() => {
          void fetchFrame(url, controller.signal).then(blob => {
            if (live) loaded[i] = URL.createObjectURL(blob);
          }).catch(() => {}).finally(() => release());
        });
        turns.push(release);
      });
      timer = window.setInterval(() => {
        // The next frame that has loaded, after the one showing.
        for (let step = 1; step <= urls.length; step++) {
          const next = (shown + step) % urls.length;
          if (loaded[next]) {
            if (next !== shown) setFrame(loaded[next]);
            shown = next;
            return;
          }
        }
      }, EVERY);
    }), REST);
    return () => {
      live = false;
      window.clearTimeout(rest);
      window.clearInterval(timer);
      // Frames still on their way when the pointer leaves are let go: each holds a decode the project the editor
      // opens next would wait behind.
      controller.abort();
      for (const release of turns) release();
      for (const url of loaded) if (url) URL.revokeObjectURL(url);
      setFrame(undefined);
    };
  }, [hovering, hasVideo, projectId, posterMedia, device]);
  return { frame, onPointerEnter: () => setHovering(true), onPointerLeave: () => setHovering(false) };
}
