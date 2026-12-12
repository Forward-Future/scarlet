import { useEffect, useMemo, useState } from "react";
import type { DeviceIdentity, UsageEntry, UsageGroup, UsageResponse, UsageTotals } from "@scarlet/shared";
import { clientForDevice, errorMessage } from "../../lib/client";
import { peerStatus } from "../../lib/deviceScope";
import { useDeviceList } from "../../lib/linkedDevices";

interface ProjectMeta {
  name: string;
  trashed: boolean;
  computer?: string;
}

async function readSummary(client: ReturnType<typeof clientForDevice>, byProject: UsageResponse) {
  if (byProject.entries) return { entries: byProject.entries, previousIds: byProject.previousIds };
  if (byProject.breakdowns) return { entries: undefined, byProject, ...byProject.breakdowns };
  // A linked computer on an older release still serves each grouping separately.
  const [agent, model, day] = await Promise.all([
    client.usage("agent"), client.usage("model"), client.usage("day").catch(() => null),
  ]);
  return { entries: undefined, byProject, agent: agent.groups, model: model.groups, day: day?.groups };
}

async function readNames(client: ReturnType<typeof clientForDevice>, report: UsageResponse) {
  const names = new Map<string, ProjectMeta>();
  if (report.projects) {
    for (const { id, name, trashed } of report.projects) names.set(id, { name, trashed });
    return { names, namesComplete: true };
  }
  const [projects, trash] = await Promise.all([client.projects().catch(() => null), client.trash().catch(() => null)]);
  for (const p of trash?.projects ?? []) names.set(p.id, { name: p.name, trashed: true });
  for (const p of projects?.projects ?? []) names.set(p.id, { name: p.name, trashed: false });
  return { names, namesComplete: !!projects && !!trash };
}

async function readUsage(id: string, includeRuns: boolean) {
  // An empty id always reads this computer, even over a project open on a linked computer.
  const client = clientForDevice(id);
  const report = await client.usage("project", { includeRuns, report: true });
  const [summary, labels] = await Promise.all([readSummary(client, report), readNames(client, report)]);
  return { summary, ...labels };
}

type Report = Awaited<ReturnType<typeof readUsage>>;
type Read = Report | { error: string };

function add(a: UsageTotals, b: UsageTotals): UsageTotals {
  return {
    runs: a.runs + b.runs,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    firstAt: !a.firstAt || (b.firstAt && b.firstAt < a.firstAt) ? b.firstAt : a.firstAt,
    lastAt: !a.lastAt || (b.lastAt && b.lastAt > a.lastAt) ? b.lastAt : a.lastAt,
  };
}

type Groups = Map<string | null, UsageGroup>;
function count(groups: Groups, key: string | null, totals: UsageTotals) {
  const prev = groups.get(key);
  groups.set(key, { ...(prev ? add(prev, totals) : totals), key });
}

type Source = { id: string; device: DeviceIdentity; read: Report };

/** Moving a project leaves its history in Trash on the sender. Prefer its active copy, even when filtering. */
function uniqueRuns(sources: Source[]) {
  const owners = new Map<string, { source: Source; entry: UsageEntry }>();
  const previous = new Map(sources.flatMap(s => Object.entries(s.read.summary.previousIds ?? {})));
  for (const source of sources) {
    for (const entry of source.read.summary.entries ?? []) {
      // Each computer knows the ids it replaced. A project can travel back and forth more than once.
      let id = entry.id;
      for (let i = 0; i < previous.size && previous.has(id); i++) id = previous.get(id)!;
      const prev = owners.get(id);
      if (prev) {
        const active = source.read.names.get(entry.projectId)?.trashed === false;
        const wasActive = prev.source.read.names.get(prev.entry.projectId)?.trashed === false;
        // Break ties the same way on both computers, independent of response order.
        if (active === wasActive ? source.device.id >= prev.source.device.id : wasActive) continue;
      }
      owners.set(id, { source, entry });
    }
  }
  return owners.values();
}

function combine(sources: Source[], selected: string, labelComputers: boolean) {
  const includes = (s: Source) => selected === "all" || s.id === selected;
  if (!sources.some(includes)) return null;
  const projects = new Map<string, ProjectMeta>();
  const byProject: Groups = new Map(), byAgent: Groups = new Map(), byModel: Groups = new Map(), byDay: Groups = new Map();
  let total: UsageTotals = { runs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    reasoningTokens: 0, totalTokens: 0, firstAt: null, lastAt: null };
  let daysComplete = true;

  function project(source: Source, projectId: string | null, totals: UsageTotals) {
    const key = source.id + "/" + projectId;
    if (!projects.has(key)) {
      const meta = source.read.names.get(projectId ?? "");
      projects.set(key, {
        name: meta?.name ?? (source.read.namesComplete ? "Deleted project" : "Unknown project"),
        trashed: !!meta?.trashed,
        computer: labelComputers ? source.device.name : undefined,
      });
    }
    count(byProject, key, totals);
  }

  for (const { source, entry } of uniqueRuns(sources)) {
    if (!includes(source)) continue;
    const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, at } = entry;
    const run = { runs: 1, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens,
      totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens, firstAt: at, lastAt: at };
    total = add(total, run);
    project(source, entry.projectId, run);
    count(byAgent, entry.agent, run);
    count(byModel, entry.model, run);
    count(byDay, usageDay(new Date(at)), run);
  }

  // Single-computer libraries and older linked releases provide grouped totals.
  for (const source of sources) {
    const summary = source.read.summary;
    if (!includes(source) || summary.entries) continue;
    total = add(total, summary.byProject.total);
    for (const row of summary.byProject.groups) project(source, row.key, row);
    for (const row of summary.agent) count(byAgent, row.key, row);
    for (const row of summary.model) count(byModel, row.key, row);
    if (!summary.day && summary.byProject.total.runs) daysComplete = false;
    for (const row of summary.day ?? []) count(byDay, row.key, row);
  }
  const legacy = sources.filter(s => !s.read.summary.entries && s.read.summary.byProject.total.runs);
  const mixed = labelComputers && legacy.length > 0 && sources.filter(s => s.read.summary.entries?.length || s.read.summary.byProject?.total.runs).length > 1;
  return { total, projects, mixed, byProject: [...byProject.values()], byAgent: [...byAgent.values()],
    byModel: [...byModel.values()], byDay: daysComplete ? [...byDay.values()] : null };
}

export function usageDay(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function useComputerUsage() {
  const { view, refresh: refreshDevices, error: deviceError } = useDeviceList();
  const [filter, setFilter] = useState("all");
  const [revision, setRevision] = useState(0);
  const [reads, setReads] = useState<Record<string, Read>>({});
  const computers = useMemo(() => {
    const peers = view && view.state !== "off" && view.state !== "unavailable" ? view.peers : [];
    return [
      { id: "", device: view?.device ?? { id: "", name: "This computer" }, status: "online" as const },
      ...peers.map(device => ({ id: device.id, device, status: peerStatus(device) })),
    ];
  }, [view]);
  const selected = computers.some(c => c.id === filter) ? filter : "all";
  useEffect(() => { if (selected !== filter) setFilter(selected); }, [selected, filter]);

  // Heartbeats can change other device details. Only a change in reachability or a refresh needs a new report.
  const linked = computers.length > 1;
  const online = computers.filter(c => c.id && c.status === "online").map(c => c.id).sort().join(",");
  useEffect(() => {
    let live = true;
    setReads({});
    for (const id of ["", ...online.split(",").filter(Boolean)]) {
      void readUsage(id, linked).catch(e => ({ error: errorMessage(e) })).then(read => {
        if (live) setReads(prev => ({ ...prev, [id]: read }));
      });
    }
    return () => { live = false; };
  }, [linked, online, revision]);

  const available = useMemo(() => computers.map(c => ({
    ...c, read: c.status === "online" ? reads[c.id] : undefined,
  })), [computers, reads]);
  const scope = available.filter(c => selected === "all" || c.id === selected);
  const usage = useMemo(() => {
    const sources = available.flatMap(({ id, device, read }) => read && !("error" in read) ? [{ id, device, read }] : []);
    return combine(sources, selected, selected === "all" && linked);
  }, [available, selected, linked]);
  const loading = scope.some(c => c.status === "online" && !c.read);
  const refresh = () => { setRevision(n => n + 1); refreshDevices(); };
  return { usage, computers, scope, selected, setFilter, loading, refresh, deviceError };
}
