import { trackSave } from "../lib/pendingSaves";
import { create } from "zustand";
import type {
  CreateLearnSessionRequest,
  LearnSession,
  UpdateLearnSessionRequest,
} from "@scarlet/shared";
import { errorMessage } from "../lib/client";
import { computerApi, sameComputer } from "../lib/computerApi";
import { changedDuringLoad } from "./changedDuringLoad";

interface LearnState {
  sessions: LearnSession[];
  status: "idle" | "loading" | "ready" | "error";
  error: string | null;
  load(): Promise<void>;
  apply(session: LearnSession): void;
  removeLocal(id: string): void;
  create(body?: CreateLearnSessionRequest): Promise<LearnSession>;
  update(id: string, body: UpdateLearnSessionRequest): Promise<LearnSession>;
  remove(id: string): Promise<void>;
}

const sortSessions = (list: LearnSession[]) =>
  [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt));

let loading: { job: Promise<void>; current(): boolean } | undefined;
const changes = changedDuringLoad<LearnSession>();

export const useLearnStore = create<LearnState>((set, get) => ({
  sessions: [],
  status: "idle",
  error: null,
  load() {
    if (loading?.current()) return loading.job;
    set({ status: "loading", error: null });
    const read = changes.begin();
    const current = sameComputer();
    const job = computerApi().learnSessions()
      .then(({ learnSessions }) => {
        if (current()) set({ sessions: sortSessions(read.merge(learnSessions)), status: "ready", error: null });
      })
      .catch(err => {
        if (current()) set({ status: "error", error: errorMessage(err) });
      })
      .finally(() => {
        if (loading?.job === job) loading = undefined;
        read.end();
      });
    loading = { job, current };
    return job;
  },
  apply(session) {
    changes.set(session.id, session);
    const rest = get().sessions.filter(s => s.id !== session.id);
    set({ sessions: sortSessions([...rest, session]) });
  },
  removeLocal(id) {
    changes.set(id, null);
    set({ sessions: get().sessions.filter(s => s.id !== id) });
  },
  async create(body = {}) {
    const { learnSession } = await trackSave(computerApi().createLearnSession(body));
    get().apply(learnSession);
    return learnSession;
  },
  async update(id, body) {
    const { learnSession } = await trackSave(computerApi().updateLearnSession(id, body));
    get().apply(learnSession);
    return learnSession;
  },
  async remove(id) {
    await trackSave(computerApi().deleteLearnSession(id));
    get().removeLocal(id);
  },
}));
