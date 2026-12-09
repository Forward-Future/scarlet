import { useMemo, useState } from "react";
import {
  AGENT_LABEL,
  chooseImageGenerator,
  chooseListener,
  chooseWatcher,
  formatSelectedModelName,
  inspectSelectedModels,
  parseModelSetting,
  taskModelChoice,
  type AgentId,
  type ComputerProviderStatus,
  type DeviceIdentity,
} from "@scarlet/shared";
import { errorMessage } from "../../lib/client";
import { plural } from "../../lib/format";
import { useHostsStore } from "../../stores/hosts";
import { ProviderIcon } from "../agent/ModelProviders";
import { ComputerIcon } from "../ui/ComputerIcon";
import { Icon, InlineError, Spinner, type IconName } from "../ui/primitives";

function providerStatusLine(p: ComputerProviderStatus, computerName: string): { text: string; tone: "ok" | "warn" | "dim" } {
  switch (p.status) {
    case "signed_in": {
      const parts: string[] = [];
      if (p.plan) parts.push(p.plan);
      else if (p.auth === "subscription") parts.push("Signed in");
      else if (p.auth === "api_key") parts.push("API key");
      else parts.push("Signed in");
      if (p.models.length > 0) parts.push(plural(p.models.length, "model"));
      return { text: parts.join(" · "), tone: "ok" };
    }
    case "signed_out":
      return { text: `Signed out on ${computerName}`, tone: "warn" };
    case "invalid_key":
      return { text: `Invalid key on ${computerName}`, tone: "warn" };
    case "not_installed":
      return { text: `Not installed on ${computerName}`, tone: "dim" };
    case "offline":
    default:
      return { text: `Unavailable on ${computerName}`, tone: "dim" };
  }
}

/**
 * Shows live provider sign-in and Vision / Hearing / Editing task model status for a linked computer
 * (such as Mac Studio) when editing one of its projects, instead of showing this local computer's settings.
 */
export function RemoteProvidersView({
  computerName,
  device,
}: {
  computerName: string;
  device?: Pick<DeviceIdentity, "name" | "kind">;
}) {
  const hosts = useHostsStore((s) => s.hosts);
  const status = useHostsStore((s) => s.status);
  const modelSettings = useHostsStore((s) => s.modelSettings);
  const load = useHostsStore((s) => s.load);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");

  const report = useMemo(
    () => inspectSelectedModels({ hosts, settings: modelSettings, computerName }),
    [hosts, modelSettings, computerName],
  );

  const onlineAgents = useMemo(
    () => hosts.filter((h) => h.online && h.agents.length > 0).flatMap((h) => h.agents),
    [hosts],
  );

  const refresh = async () => {
    setRefreshing(true);
    setError("");
    try {
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setRefreshing(false);
    }
  };

  const rolesAffectedBy = (agentId: AgentId): string[] => {
    const out: string[] = [];
    for (const issue of [...report.explicitHelperIssues, ...report.autoHelperWarnings]) {
      if (issue.agent !== agentId) continue;
      const detail = issue.explicit && issue.model ? `${issue.roleLabel} (${issue.modelLabel})` : issue.roleLabel;
      if (!out.includes(detail)) out.push(detail);
    }
    return out;
  };

  const helperRow = (role: "vision" | "hearing" | "imageGeneration", title: string, icon: "film" | "audio" | "image", setting?: string) => {
    const val = setting ?? "auto";
    if (val === "off") {
      return { key: role, icon, title, value: "Off", warn: false };
    }
    const chosen = role === "vision"
      ? chooseWatcher(onlineAgents, val)
      : role === "hearing"
      ? chooseListener(onlineAgents, val)
      : chooseImageGenerator(onlineAgents, val);
    if (chosen) {
      const label = formatSelectedModelName(chosen.agent, chosen.model, hosts);
      return { key: role, icon, title, value: val === "auto" ? `Automatic · ${label}` : label, warn: false };
    }
    const issue = [...report.explicitHelperIssues, ...report.autoHelperWarnings].find((i) => i.role === role);
    if (issue) {
      const text = issue.explicit
        ? `${issue.modelLabel} · ${issue.reason === "signed_out" ? "Signed out" : issue.reason === "not_installed" ? "Not installed" : "Unavailable"}`
        : `None · ${issue.agent ? AGENT_LABEL[issue.agent] : "Provider"} signed out`;
      return { key: role, icon, title, value: text, warn: true };
    }
    const parsed = parseModelSetting(val);
    if (parsed) {
      return { key: role, icon, title, value: `${formatSelectedModelName(parsed.agent, parsed.model, hosts)} · Unavailable`, warn: true };
    }
    return { key: role, icon, title, value: "None", warn: false };
  };

  const taskRows = (modelSettings?.taskModels ?? [])
    .filter((t) => t.model !== "same")
    .map((t) => {
      const choice = taskModelChoice(t);
      const issue = report.explicitHelperIssues.find((i) => i.role === "task" && i.taskTypeId === t.id);
      const modelLabel = choice ? formatSelectedModelName(choice.agent, choice.model, hosts) : t.model;
      return {
        key: `task:${t.id}`,
        icon: "stack" as IconName,
        title: t.name,
        value: issue
          ? `${modelLabel} · ${issue.reason === "signed_out" ? "Signed out" : issue.reason === "not_installed" ? "Not installed" : "Unavailable"}`
          : modelLabel,
        warn: Boolean(issue),
      };
    });

  const mediaRows = modelSettings
    ? [
        helperRow("vision", "Vision", "film", modelSettings.watching),
        helperRow("hearing", "Hearing", "audio", modelSettings.listening),
        helperRow("imageGeneration", "Image generation", "image", modelSettings.imageGeneration),
        ...taskRows,
      ]
    : [];

  return (
    <div className="space-y-4" data-remote-providers={computerName}>
      <div className="flex items-start justify-between gap-3 rounded-lg border border-line/70 bg-bg/60 px-3.5 py-2.5">
        <div className="min-w-0 text-[12.5px] leading-relaxed text-muted">
          <div className="flex items-center gap-1.5 font-medium text-fg mb-0.5">
            {device && <ComputerIcon device={device} size={13} />}
            <span>Running on {computerName}</span>
          </div>
          <p>
            Edits in this project run on {computerName}. Sign in or change model settings in Scarlet on {computerName}, then refresh here.
          </p>
        </div>
        <button
          type="button"
          className="btn-quiet shrink-0 text-[12px] py-1 px-2.5"
          disabled={refreshing}
          onClick={() => void refresh()}
        >
          {refreshing ? <Spinner className="size-3" /> : <Icon name="refresh" size={12} />}
          <span>{refreshing ? "Refreshing…" : "Refresh"}</span>
        </button>
      </div>

      {error && <InlineError>{error}</InlineError>}

      <div>
        <h3 className="text-[11.5px] font-medium uppercase tracking-wide text-dim mb-1.5">
          Providers on {computerName}
        </h3>
        {!report.hasScannedOnlineHost && status === "loading" ? (
          <div className="flex items-center gap-2 py-3 text-[12.5px] text-muted">
            <Spinner className="size-3.5" />
            <span>Checking providers on {computerName}…</span>
          </div>
        ) : report.providers.length === 0 ? (
          <p className="py-2 text-[12.5px] text-muted">
            No online model host reported from {computerName} yet. Make sure Scarlet is open on {computerName} and click Refresh.
          </p>
        ) : (
          <ul className="divide-y divide-line/60 rounded-lg border border-line/70 bg-panel/40 px-3.5">
            {report.providers.map((p) => {
              const info = providerStatusLine(p, computerName);
              const affected = info.tone === "warn" ? rolesAffectedBy(p.id) : [];
              const dotClass = info.tone === "ok" ? "bg-ok" : info.tone === "warn" ? "bg-warn" : "bg-dim";
              return (
                <li key={p.id} className="flex items-start gap-3 py-2.5" data-remote-provider={p.id} data-provider-status={p.status}>
                  <span className={`mt-1.5 size-2 rounded-full shrink-0 ${dotClass}`} aria-hidden />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-[13px] text-fg">
                      <ProviderIcon id={p.id} size={13} />
                      <span className="font-medium">{p.label}</span>
                    </div>
                    <div className={`text-[12px] ${info.tone === "warn" ? "text-warn" : info.tone === "ok" ? "text-muted" : "text-dim"}`}>
                      {info.text}
                    </div>
                    {affected.length > 0 && (
                      <div className="mt-0.5 text-[11.5px] text-muted">
                        Affects: {affected.join(", ")}
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {mediaRows.length > 0 && (
        <div>
          <h3 className="text-[11.5px] font-medium uppercase tracking-wide text-dim mb-1.5">
            Audio, video &amp; task models on {computerName}
          </h3>
          <ul className="divide-y divide-line/60 rounded-lg border border-line/70 bg-panel/40 px-3.5">
            {mediaRows.map((row) => (
              <li key={row.key} className="flex items-center justify-between gap-3 py-2 text-[12.5px]">
                <span className="flex items-center gap-2 text-fg">
                  <span className="text-muted"><Icon name={row.icon} size={13} /></span>
                  <span>{row.title}</span>
                </span>
                <span className={`truncate text-right ${row.warn ? "text-warn font-medium" : "text-muted"}`}>
                  {row.value}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
