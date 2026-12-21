import { useLayoutEffect, useRef } from "react";

const timing = { duration: 330, easing: "cubic-bezier(.22,.78,.24,1)" };
const canMove = () => typeof Element.prototype.animate === "function" && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
const rowFor = (rail: HTMLElement, key: string) => rail.querySelector<HTMLElement>(`li[data-revision-key="${CSS.escape(key)}"]`);

interface Origin {
  rail: HTMLElement;
  key: string;
  top: number;
  neighbors: Map<HTMLElement, number>;
}

function capture(key: string): Origin | undefined {
  const rail = document.getElementById("simple-review-rail");
  if (!rail || rail.hidden || !canMove()) return;
  const row = rowFor(rail, key);
  if (!row || row.hasAttribute("data-working")) return;
  const rect = row.getBoundingClientRect();
  const viewport = row.closest(".review-sec-body, .review-rail-scroll")?.getBoundingClientRect();
  if (!viewport || !rect.height || rect.top < viewport.top - 1 || rect.bottom > viewport.bottom + 1) return;

  // On submit, retain positions of nearby rows that may make room for the revision.
  const neighbors = new Map<HTMLElement, number>();
  for (const el of rail.querySelectorAll<HTMLElement>(".review-rail-foot > .review-sec, .conversation-row:not(.is-reviewable), .conversation-item, li[data-revision-key]")) {
    if (el === row || el.closest("[hidden]")) continue;
    const box = el.getBoundingClientRect();
    if (box.height && Math.abs(box.top - rect.top) < 400) neighbors.set(el, box.top);
  }
  return { rail, key, top: rect.top, neighbors };
}

function move({ rail, key, top, neighbors }: Origin, release: () => void) {
  if (!rail.isConnected || rail.hidden || !canMove()) return;
  const row = rowFor(rail, key);
  const work = row?.closest<HTMLElement>('.review-sec-body[aria-label="Working"]');
  if (!row || !work || work.hidden || !row.hasAttribute("data-working")) return;
  const box = row.getBoundingClientRect();
  const delta = top - box.top;
  // Keep scroll positions intact. Distant or clipped revisions use the ordinary arrival.
  if (!box.height || Math.abs(delta) > 340 || work.scrollHeight > work.clientHeight) return;

  // A newly opened Working section can displace Done by several rows. Never slide
  // just part of a list through its stationary neighbors or its scroll boundary.
  const done = rail.querySelector<HTMLElement>('.review-sec-body[aria-label="Done"]');
  const shifts: [HTMLElement, number][] = [];
  if (!done || done.hidden || done.scrollHeight <= done.clientHeight) {
    for (const [el, before] of neighbors) {
      if (!el.isConnected || el.closest("[hidden]")) continue;
      const distance = before - el.getBoundingClientRect().top;
      if (Math.abs(distance) >= 80) {
        shifts.length = 0;
        break;
      }
      if (Math.abs(distance) > 1) shifts.push([el, distance]);
    }
  }

  // Move the actual list item, including the conversation button, over the section heading.
  // Let a short list paint outside its box only while its rows are changing places.
  const unclipped = [work, work.parentElement!];
  if (shifts.length && done && !done.hidden) unclipped.push(done);
  for (const el of [work, row]) {
    for (const animation of el.getAnimations?.() ?? []) {
      if ("animationName" in animation && (animation.animationName === "polish-rise-in" || animation.animationName === "polish-fade-in")) animation.finish();
    }
  }
  for (const el of unclipped) el.style.overflow = "visible";
  work.style.zIndex = "4";
  const slide = (el: HTMLElement, y: number) => el.animate([{ transform: `translateY(${y}px)` }, { transform: "none" }], timing);
  const main = slide(row, delta);
  const animations = [main, ...shifts.map(([el, y]) => slide(el, y))];
  const button = row.querySelector<HTMLElement>("button.simple-edit");
  if (button) animations.push(button.animate([
    { backgroundColor: "#303030" },
    { offset: .54, backgroundColor: "#3a3a3a", boxShadow: "inset 0 0 0 1px #626262, 0 5px 12px #0006" },
    { backgroundColor: "#303030" },
  ], timing));

  const clear = () => {
    main.onfinish = main.oncancel = null;
    for (const el of unclipped) el.style.overflow = "";
    work.style.zIndex = "";
    release();
  };
  main.onfinish = main.oncancel = clear;
  return () => {
    clear();
    for (const animation of animations) animation.cancel();
  };
}

/** Capture the selected edit just before sending. The store moves it immediately, even while queued. */
export function useRevisionMotion(sending?: string) {
  const origin = useRef<Origin | undefined>(undefined);
  const cancel = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => () => cancel.current?.(), []);
  useLayoutEffect(() => {
    const before = origin.current;
    origin.current = undefined;
    if (before && before.key === sending) cancel.current = move(before, () => { cancel.current = undefined; });
  }, [sending]);
  return (key: string) => {
    cancel.current?.();
    origin.current = capture(key);
  };
}
