/** Shared state for the report form, follow-up notes and recent on-screen errors. */
import { create } from "zustand";
import { logPath } from "./appLog";
import type { ProblemReportWords } from "./desktop";

/** A report already sent, that the editor can add what happened to. */
export interface SentReport { id: string; reference: string; about?: string; includeLogs: boolean }

export const useProblemReport = create<{
  open: boolean;
  /** Set when the form adds details to a report already sent. */
  follows?: SentReport;
  /** Reports the editor added details to, by id. */
  detailed: string[];
  show(): void;
  addDetails(report: SentReport): void;
  markDetailed(id: string): void;
  hide(): void;
}>((set) => ({
  open: false,
  follows: undefined,
  detailed: [],
  show: () => set(s => s.open ? s : { open: true, follows: undefined }),
  addDetails: (follows) => set({ open: true, follows }),
  markDetailed: (id) => set(s => ({ detailed: [...s.detailed, id] })),
  hide: () => set({ open: false, follows: undefined }),
}));

/** The selected error is part of the report. Other errors and the page are optional diagnostics. */
export function reportWords(description: string, includeLogs: boolean, about?: string): ProblemReportWords {
  const words = { description, includeLogs, about: about?.trim() || undefined };
  return includeLogs ? { ...words, page: logPath(location.href), onScreen: recentOnScreenErrors() } : words;
}

/** How many recent errors are kept, and for how long they count as recent. */
const KEPT = 8;
const RECENT_MS = 15 * 60_000;
const shown: { at: number; text: string }[] = [];

/** An error the window put on screen, as its log records it (no field contents, no addresses). */
export function noteOnScreenError(text: string, at = Date.now()) {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat || shown.at(-1)?.text === flat) return;
  shown.push({ at, text: flat });
  if (shown.length > KEPT) shown.shift();
}

/** The errors shown in the last quarter hour, oldest first. */
export function recentOnScreenErrors(now = Date.now()) {
  return shown.filter(e => now - e.at <= RECENT_MS).map(e => e.text);
}

export function forgetOnScreenErrors() {
  shown.length = 0;
}
