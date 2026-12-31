import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_TASK_MODELS,
  REVIEW_TASK_ID,
  taskModelRevision,
  type ServerSettings,
  type TaskModelConfiguration,
  type TaskModelType,
} from "@scarlet/shared";
import { afterEach, expect, it, vi } from "vitest";
import { openDb, type Db, type Statement } from "../db.js";
import { SettingsRepo } from "../repo/settings.js";
import type { DeviceLinks } from "./links.js";
import { TaskModelSync } from "./taskModelSync.js";

const LOCAL_ID = "22222222-2222-4222-8222-222222222222";
const OLDER_ID = "11111111-1111-4111-8111-111111111111";
const NEWER_ID = "33333333-3333-4333-8333-333333333333";

const WRITE_SQL = /\b(INSERT|UPDATE|DELETE|REPLACE)\b/i;

type SnapshotShape = ReturnType<TaskModelSync["snapshot"]>;

interface RawDb {
  exec(sql: string): void;
}

interface Harness {
  dbPath: string;
  db: Db;
  raw: RawDb;
  beforeBeginImmediate?: () => void;
  settings: SettingsRepo;
  sync: TaskModelSync;
  events: Array<{ type: string }>;
  notify: ReturnType<typeof vi.fn<() => void>>;
  getSettings: ReturnType<typeof vi.fn<() => ServerSettings>>;
  updateSettings: ReturnType<typeof vi.spyOn>;
  counters: {
    beginImmediate: number;
    transactions: number;
    writes: string[];
    snapshotReads: number;
  };
  resetCounters(): void;
  totalChanges(): number;
  storedSnapshot(): SnapshotShape | undefined;
  storedSettingsJson(): string | undefined;
  close(): void;
}

const harnesses: Harness[] = [];

function createHarness(): Harness {
  const root = mkdtempSync(join(tmpdir(), "scarlet-task-model-sync-noop-"));
  const dbPath = join(root, "scarlet.db");
  const db = openDb(dbPath);
  const raw = (db as unknown as { raw: RawDb }).raw;
  const wrapped = new WeakSet<Statement>();
  const counters = {
    beginImmediate: 0,
    transactions: 0,
    writes: [] as string[],
    snapshotReads: 0,
  };

  const origPrepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    const stmt = origPrepare(sql);
    if (!wrapped.has(stmt)) {
      wrapped.add(stmt);
      const origRun = stmt.run.bind(stmt);
      stmt.run = (...params: unknown[]) => {
        if (WRITE_SQL.test(sql)) counters.writes.push(sql);
        return origRun(...params);
      };
      const origGet = stmt.get.bind(stmt);
      stmt.get = (...params: unknown[]) => {
        if (sql.includes("FROM linked_task_models")) counters.snapshotReads++;
        return origGet(...params);
      };
    }
    return stmt;
  });

  const origRawExec = raw.exec.bind(raw);
  vi.spyOn(raw, "exec").mockImplementation((sql: string) => {
    if (/^\s*BEGIN\s+IMMEDIATE\b/i.test(sql)) {
      harness.beforeBeginImmediate?.();
      counters.beginImmediate++;
    }
    if (WRITE_SQL.test(sql)) counters.writes.push(sql);
    return origRawExec(sql);
  });

  const origTransaction = db.transaction.bind(db);
  vi.spyOn(db, "transaction").mockImplementation(((fn: (...args: unknown[]) => unknown, mode?: "deferred" | "immediate") => {
    const run = origTransaction(fn, mode);
    return (...args: unknown[]) => {
      counters.transactions++;
      return run(...args);
    };
  }) as Db["transaction"]);

  const settings = new SettingsRepo(db);
  const events: Array<{ type: string }> = [];
  const notify = vi.fn<() => void>();
  const getSettings = vi.fn<() => ServerSettings>(() => settings.get());
  const updateSettings = vi.spyOn(settings, "update");
  const links = {
    id: LOCAL_ID,
    ctx: {
      db,
      repos: { settings },
      settings: getSettings,
      bus: {
        publish(event: { type: string }) {
          events.push(event);
        },
      },
    },
  } as unknown as DeviceLinks;

  const sync = new TaskModelSync(links, notify);

  const resetCounters = () => {
    counters.beginImmediate = 0;
    counters.transactions = 0;
    counters.writes.length = 0;
    counters.snapshotReads = 0;
    events.length = 0;
    notify.mockClear();
    getSettings.mockClear();
    updateSettings.mockClear();
  };

  const totalChanges = () => (origPrepare("SELECT total_changes() AS count").get() as { count: number }).count;
  const storedSnapshot = () => {
    const row = origPrepare("SELECT json FROM linked_task_models WHERE id=1").get() as { json: string } | undefined;
    return row ? JSON.parse(row.json) as SnapshotShape : undefined;
  };
  const storedSettingsJson = () => {
    const row = origPrepare("SELECT json FROM settings WHERE id=1").get() as { json: string } | undefined;
    return row?.json;
  };

  const harness: Harness = {
    dbPath,
    db,
    raw,
    settings,
    sync,
    events,
    notify,
    getSettings,
    updateSettings,
    counters,
    resetCounters,
    totalChanges,
    storedSnapshot,
    storedSettingsJson,
    close() {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  harnesses.push(harness);
  return harness;
}

function seedCustomChoices(h: Harness, at: number) {
  vi.spyOn(Date, "now").mockReturnValue(at);
  const motion: TaskModelType = {
    ...DEFAULT_TASK_MODELS[0]!,
    model: "test:graphics",
    effort: "high",
    serviceTier: "fast",
  };
  const review: TaskModelType = {
    id: REVIEW_TASK_ID,
    name: "Review",
    description: "",
    model: "test:review",
    effort: "medium",
  };
  const preset: TaskModelConfiguration = {
    id: "aaaaaaaaaaaa",
    name: "Interview",
    settings: {
      listening: "test:preset-audio",
      watching: "auto",
      imageGeneration: "off",
      taskModels: [motion],
    },
  };
  h.settings.update({
    listening: { model: "test:ears", effort: "high" },
    watching: "test:eyes",
    imageGeneration: "off",
    taskModels: [motion, review],
    taskModelConfigurations: [preset],
  });
  return { motion, review, preset, snapshot: h.sync.snapshot() };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (harnesses.length) harnesses.pop()!.close();
});

it("skips BEGIN IMMEDIATE and writes when remote matches the saved snapshot or is strictly older", () => {
  const h = createHarness();
  const baseTime = 1_700_000_000_000;
  const maxTime = baseTime + 60_000;
  const { motion, review, snapshot } = seedCustomChoices(h, baseTime);
  const expectedLocalRevision = taskModelRevision(h.settings.get());
  const savedBefore = h.storedSnapshot();
  const settingsBefore = h.storedSettingsJson();

  // 1. Identical remote snapshot.
  h.resetCounters();
  const changesBeforeEqual = h.totalChanges();
  expect(h.sync.accept(structuredClone(snapshot), maxTime)).toBe(expectedLocalRevision);
  expect(h.counters.beginImmediate).toBe(0);
  expect(h.counters.transactions).toBe(0);
  expect(h.counters.writes).toEqual([]);
  expect(h.totalChanges()).toBe(changesBeforeEqual);
  expect(h.events).toEqual([]);
  expect(h.notify).not.toHaveBeenCalled();
  expect(h.updateSettings).not.toHaveBeenCalled();
  expect(h.storedSnapshot()).toEqual(savedBefore);
  expect(h.storedSettingsJson()).toBe(settingsBefore);

  // 2. Strictly older remote with different choices returns remote's revision without locking.
  const olderMotion: TaskModelType = {
    ...motion,
    model: "test:older-graphics",
  };
  const olderPreset: TaskModelConfiguration = {
    id: "aaaaaaaaaaaa",
    name: "Older interview",
    settings: {
      listening: "auto",
      watching: "off",
      imageGeneration: "test:older-img",
      taskModels: [olderMotion],
    },
  };
  const olderRemote = {
    listening: { time: baseTime - 10, origin: NEWER_ID, value: "test:older-ears" as const },
    watching: { time: baseTime - 10, origin: NEWER_ID, value: "auto" as const },
    imageGeneration: { time: baseTime - 10, origin: NEWER_ID, value: "test:older-images" as const },
    tasks: [
      { time: baseTime - 10, origin: NEWER_ID, id: olderMotion.id, position: 0, value: olderMotion },
      { time: baseTime - 10, origin: NEWER_ID, id: review.id, position: 1, value: null },
    ],
    configurations: [
      { time: baseTime - 10, origin: NEWER_ID, id: olderPreset.id, value: olderPreset },
    ],
  };
  const expectedOlderRevision = taskModelRevision({
    listening: "test:older-ears",
    watching: "auto",
    imageGeneration: "test:older-images",
    taskModels: [olderMotion],
    taskModelConfigurations: [olderPreset],
  });
  expect(expectedOlderRevision).not.toBe(expectedLocalRevision);

  h.resetCounters();
  const changesBeforeOlder = h.totalChanges();
  expect(h.sync.accept(olderRemote, maxTime)).toBe(expectedOlderRevision);
  expect(h.counters.beginImmediate).toBe(0);
  expect(h.counters.transactions).toBe(0);
  expect(h.counters.writes).toEqual([]);
  expect(h.totalChanges()).toBe(changesBeforeOlder);
  expect(h.events).toEqual([]);
  expect(h.notify).not.toHaveBeenCalled();
  expect(h.updateSettings).not.toHaveBeenCalled();
  expect(h.storedSnapshot()).toEqual(savedBefore);
  expect(h.storedSettingsJson()).toBe(settingsBefore);

  // 3. Same timestamp with lower origin UUID also loses tie-break without locking.
  const tiedOlderOrigin = {
    ...structuredClone(snapshot),
    listening: { time: baseTime, origin: OLDER_ID, value: "off" as const },
  };
  const expectedTiedRevision = taskModelRevision({
    ...h.settings.get(),
    listening: "off",
  });
  expect(expectedTiedRevision).not.toBe(expectedLocalRevision);

  h.resetCounters();
  expect(h.sync.accept(tiedOlderOrigin, maxTime)).toBe(expectedTiedRevision);
  expect(h.counters.beginImmediate).toBe(0);
  expect(h.counters.writes).toEqual([]);
  expect(h.events).toEqual([]);
  expect(h.storedSnapshot()).toEqual(savedBefore);

  // 4. Legacy peer omitting `configurations` does not lock and returns its configuration-less revision.
  const { configurations: _omitted, ...legacyRemote } = structuredClone(snapshot);
  const expectedLegacyRevision = taskModelRevision({
    listening: h.settings.get().listening,
    watching: h.settings.get().watching,
    imageGeneration: h.settings.get().imageGeneration,
    taskModels: h.settings.get().taskModels,
  });
  expect(expectedLegacyRevision).not.toBe(expectedLocalRevision);

  h.resetCounters();
  expect(h.sync.accept(legacyRemote, maxTime)).toBe(expectedLegacyRevision);
  expect(h.counters.beginImmediate).toBe(0);
  expect(h.counters.writes).toEqual([]);
  expect(h.events).toEqual([]);
  expect(h.storedSnapshot()).toEqual(savedBefore);
});

it("enters BEGIN IMMEDIATE and persists the initial snapshot on first accept when linked_task_models is empty", () => {
  const h = createHarness();
  expect(h.storedSnapshot()).toBeUndefined();

  const defaults = h.settings.get();
  const remoteDefaults = {
    listening: { time: 0, origin: LOCAL_ID, value: defaults.listening },
    watching: { time: 0, origin: LOCAL_ID, value: defaults.watching },
    imageGeneration: { time: 0, origin: LOCAL_ID, value: defaults.imageGeneration },
    tasks: defaults.taskModels.map((value, position) => ({ time: 0, origin: LOCAL_ID, id: value.id, position, value })),
    configurations: [],
  };

  h.resetCounters();
  const revision = h.sync.accept(remoteDefaults, 60_000);
  expect(revision).toBe(taskModelRevision(defaults));
  expect(h.counters.beginImmediate).toBe(1);
  expect(h.counters.transactions).toBe(1);
  expect(h.counters.writes.some(sql => sql.includes("INSERT OR REPLACE INTO linked_task_models"))).toBe(true);
  expect(h.storedSnapshot()).toEqual(remoteDefaults);
  expect(h.updateSettings).not.toHaveBeenCalled();
  expect(h.events).toEqual([]);
  expect(h.notify).not.toHaveBeenCalled();

  // Also verify with an empty remote (tasks: []) from another origin.
  const h2 = createHarness();
  const emptyRemote = {
    listening: { time: 0, origin: OLDER_ID, value: "auto" as const },
    watching: { time: 0, origin: OLDER_ID, value: "auto" as const },
    imageGeneration: { time: 0, origin: OLDER_ID, value: "auto" as const },
    tasks: [],
    configurations: [],
  };
  h2.resetCounters();
  expect(h2.sync.accept(emptyRemote, 60_000)).toBe(taskModelRevision({
    listening: "auto",
    watching: "auto",
    imageGeneration: "auto",
    taskModels: [],
  }));
  expect(h2.counters.beginImmediate).toBe(1);
  expect(h2.storedSnapshot()).toEqual(remoteDefaults);
  expect(h2.events).toEqual([]);
});

it("enters BEGIN IMMEDIATE and persists current when local settings drifted even if remote matches current", () => {
  const h = createHarness();
  const t0 = 1_700_000_000_000;
  const t1 = t0 + 5_000;
  const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
  const initial = h.sync.snapshot();
  expect(initial.listening.value).toBe("auto");

  // Simulate another Scarlet instance writing settings directly while this one was closed.
  const external = openDb(h.dbPath);
  try {
    const externalSettings = new SettingsRepo(external);
    externalSettings.update({ listening: "test:ears-external" });
  } finally {
    external.close();
  }

  nowSpy.mockReturnValue(t1);
  const expectedCurrent = {
    ...structuredClone(initial),
    listening: { time: t1, origin: LOCAL_ID, value: "test:ears-external" as const },
  };
  // Remote matches current exactly so only `old !== current` triggers the transaction.
  const remote = structuredClone(expectedCurrent);

  h.resetCounters();
  const revision = h.sync.accept(remote, t1 + 60_000);
  expect(revision).toBe(taskModelRevision({ ...h.settings.get(), listening: "test:ears-external" }));
  expect(h.counters.beginImmediate).toBe(1);
  expect(h.counters.transactions).toBe(1);
  expect(h.counters.writes.some(sql => sql.includes("INSERT OR REPLACE INTO linked_task_models"))).toBe(true);
  expect(h.storedSnapshot()).toEqual(expectedCurrent);
  expect(h.settings.get().listening).toBe("test:ears-external");
  expect(h.updateSettings).not.toHaveBeenCalled();
  expect(h.events).toEqual([]);
  expect(h.notify).not.toHaveBeenCalled();
});

it("enters BEGIN IMMEDIATE, re-reads snapshot inside the lock, updates settings, publishes event, and saves after on newer remote", () => {
  const h = createHarness();
  const t0 = 1_700_000_000_000;
  const t1 = t0 + 1_000;
  const t2 = t0 + 2_000;
  vi.spyOn(Date, "now").mockReturnValue(t0);
  const initial = h.sync.snapshot();

  const addedTask: TaskModelType = {
    id: "credits",
    name: "Credits",
    description: "End credits",
    model: "test:titles",
  };
  const remote = {
    ...structuredClone(initial),
    listening: { time: t2, origin: NEWER_ID, value: "test:ears-remote" as const },
    tasks: [
      ...structuredClone(initial.tasks),
      { time: t2, origin: NEWER_ID, id: addedTask.id, position: 1, value: addedTask },
    ],
  };

  // Inject a concurrent external update right before BEGIN IMMEDIATE executes so the
  // pre-lock snapshot is stale; accept() must merge against the fresh post-lock snapshot.
  let injected = false;
  let snapshotReadsBeforeLock = 0;
  h.beforeBeginImmediate = () => {
    if (injected) return;
    injected = true;
    snapshotReadsBeforeLock = h.counters.snapshotReads;
    const other = openDb(h.dbPath);
    try {
      new SettingsRepo(other).update({ watching: "test:eyes-concurrent" });
      const concurrentSnapshot = {
        ...structuredClone(initial),
        watching: { time: t1, origin: NEWER_ID, value: "test:eyes-concurrent" as const },
      };
      other.prepare("INSERT OR REPLACE INTO linked_task_models VALUES(1,?)").run(JSON.stringify(concurrentSnapshot));
    } finally {
      other.close();
    }
  };

  const origSnapshot = h.sync.snapshot.bind(h.sync);
  const snapshotInTransaction: boolean[] = [];
  const snapshotSpy = vi.spyOn(h.sync, "snapshot").mockImplementation((models) => {
    snapshotInTransaction.push(h.db.inTransaction);
    return origSnapshot(models);
  });
  h.resetCounters();
  const revision = h.sync.accept(remote, t2 + 60_000);
  expect(revision).toBe(taskModelRevision({
    ...h.settings.get(),
    listening: "test:ears-remote",
    watching: initial.watching.value,
    taskModels: [...DEFAULT_TASK_MODELS, addedTask],
  }));
  expect(injected).toBe(true);
  expect(snapshotReadsBeforeLock).toBe(1);
  expect(h.counters.snapshotReads).toBe(2);
  expect(snapshotSpy).toHaveBeenCalledTimes(1);
  expect(snapshotInTransaction).toEqual([true]);
  expect(h.counters.beginImmediate).toBe(1);
  expect(h.counters.transactions).toBe(1);
  expect(h.updateSettings).toHaveBeenCalledTimes(1);
  expect(h.events).toEqual([{ type: "task_models.updated" }]);
  expect(h.notify).not.toHaveBeenCalled();

  const finalSettings = h.settings.get();
  expect(finalSettings.listening).toBe("test:ears-remote");
  expect(finalSettings.watching).toBe("test:eyes-concurrent");
  expect(finalSettings.taskModels).toEqual([...DEFAULT_TASK_MODELS, addedTask]);

  const saved = h.storedSnapshot()!;
  expect(saved.listening).toEqual({ time: t2, origin: NEWER_ID, value: "test:ears-remote" });
  expect(saved.watching).toEqual({ time: t1, origin: NEWER_ID, value: "test:eyes-concurrent" });
  expect(saved.tasks.find(t => t.id === addedTask.id)?.value).toEqual(addedTask);
});

it("does not overwrite a concurrent writer that supersedes remote before BEGIN IMMEDIATE", () => {
  const h = createHarness();
  const t0 = 1_700_000_000_000;
  const t1 = t0 + 1_000;
  const t2 = t0 + 2_000;
  vi.spyOn(Date, "now").mockReturnValue(t0);
  const initial = h.sync.snapshot();

  const remote = {
    ...structuredClone(initial),
    listening: { time: t1, origin: NEWER_ID, value: "test:ears-remote" as const },
  };
  const winningSnapshot = {
    ...structuredClone(initial),
    listening: { time: t2, origin: NEWER_ID, value: "test:ears-winner" as const },
  };

  let injected = false;
  h.beforeBeginImmediate = () => {
    if (injected) return;
    injected = true;
    const other = openDb(h.dbPath);
    try {
      new SettingsRepo(other).update({ listening: "test:ears-winner" });
      other.prepare("INSERT OR REPLACE INTO linked_task_models VALUES(1,?)").run(JSON.stringify(winningSnapshot));
    } finally {
      other.close();
    }
  };

  h.resetCounters();
  const revision = h.sync.accept(remote, t2 + 60_000);
  expect(revision).toBe(taskModelRevision({ ...h.settings.get(), listening: "test:ears-remote" }));
  expect(h.counters.beginImmediate).toBe(1);
  expect(h.counters.writes).toEqual([]);
  expect(h.updateSettings).not.toHaveBeenCalled();
  expect(h.events).toEqual([]);
  expect(h.settings.get().listening).toBe("test:ears-winner");
  expect(h.storedSnapshot()).toEqual(winningSnapshot);
});

it("throws on invalid remote payloads without calling readSnapshot or BEGIN IMMEDIATE", () => {
  const h = createHarness();
  const maxTime = 1_700_000_000_000;
  const valid = seedCustomChoices(h, maxTime - 1_000).snapshot;
  const readSnapshotSpy = vi.spyOn(h.sync as unknown as { readSnapshot: () => unknown }, "readSnapshot");

  const cases: Array<{ name: string; payload: unknown; message?: string }> = [
    { name: "bad schema", payload: { listening: "auto" } },
    { name: "invalid origin uuid", payload: { ...structuredClone(valid), listening: { time: 1, origin: "not-a-uuid", value: "auto" } } },
    {
      name: "duplicate task id",
      payload: { ...structuredClone(valid), tasks: [structuredClone(valid.tasks[0]!), structuredClone(valid.tasks[0]!)] },
      message: "Invalid linked task model entry.",
    },
    {
      name: "duplicate configuration id",
      payload: {
        ...structuredClone(valid),
        configurations: [structuredClone(valid.configurations[0]!), structuredClone(valid.configurations[0]!)],
      },
      message: "Invalid linked task model entry.",
    },
    {
      name: "mismatched task id",
      payload: {
        ...structuredClone(valid),
        tasks: [{ ...structuredClone(valid.tasks[0]!), id: "other-task" }],
      },
      message: "Invalid linked task model entry.",
    },
    {
      name: "mismatched configuration id",
      payload: {
        ...structuredClone(valid),
        configurations: [{ ...structuredClone(valid.configurations[0]!), id: "bbbbbbbbbbbb" }],
      },
      message: "Invalid linked task model entry.",
    },
    {
      name: "listening timestamp past maxTime",
      payload: { ...structuredClone(valid), listening: { time: maxTime + 1, origin: NEWER_ID, value: "auto" } },
      message: "Linked model timestamp is too far in the future.",
    },
    {
      name: "task timestamp past maxTime",
      payload: {
        ...structuredClone(valid),
        tasks: [{ ...structuredClone(valid.tasks[0]!), time: maxTime + 1 }],
      },
      message: "Linked model timestamp is too far in the future.",
    },
    {
      name: "configuration timestamp past maxTime",
      payload: {
        ...structuredClone(valid),
        configurations: [{ ...structuredClone(valid.configurations[0]!), time: maxTime + 1 }],
      },
      message: "Linked model timestamp is too far in the future.",
    },
  ];

  for (const testCase of cases) {
    h.resetCounters();
    readSnapshotSpy.mockClear();
    if (testCase.message) {
      expect(() => h.sync.accept(testCase.payload, maxTime), testCase.name).toThrow(testCase.message);
    } else {
      expect(() => h.sync.accept(testCase.payload, maxTime), testCase.name).toThrow();
    }
    expect(readSnapshotSpy, testCase.name).not.toHaveBeenCalled();
    expect(h.counters.snapshotReads, testCase.name).toBe(0);
    expect(h.getSettings, testCase.name).not.toHaveBeenCalled();
    expect(h.counters.beginImmediate, testCase.name).toBe(0);
    expect(h.counters.transactions, testCase.name).toBe(0);
    expect(h.counters.writes, testCase.name).toEqual([]);
    expect(h.events, testCase.name).toEqual([]);
  }
});

it("syncs the new-project default independently of presets, stale imports and older computers", () => {
  const a = createHarness(), b = createHarness();
  const old = { agent: "claude", model: "sample-old" };
  const picked = { agent: "claude", model: "sample-model", effort: "high", serviceTier: "fast" };
  const legacy = b.sync.snapshot();
  a.settings.update({ defaultProjectModel: picked });
  b.settings.update({ initialProjectModel: old });
  const stale = b.sync.snapshot();
  const revision = taskModelRevision(a.settings.get());
  expect(b.sync.accept(a.sync.snapshot(), Date.now())).toBe(revision);
  expect(b.settings.get().defaultProjectModel).toEqual(picked);
  b.settings.update({ initialProjectModel: old });
  b.sync.accept(legacy, Date.now());
  expect(b.settings.get().defaultProjectModel).toEqual(picked);
  a.sync.accept(stale, Date.now());
  expect(a.settings.get().defaultProjectModel).toEqual(picked);
  b.settings.update({ defaultProjectModel: old });
  a.sync.accept(b.sync.snapshot(), Date.now() + 1000);
  expect(a.settings.get().defaultProjectModel).toEqual(old);
  expect(a.settings.get().taskModels).toEqual(legacy.tasks.map(t => t.value).filter(Boolean));
  const future = b.sync.snapshot();
  future.defaultProjectModel!.time = Date.now() + 60000;
  expect(() => a.sync.accept(future, Date.now())).toThrow(/future/);
});
