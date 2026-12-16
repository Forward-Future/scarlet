import { SkillSyncContext, skillSyncWarnings } from "../lib/librarySync";
import { usePopoverDismiss, useFloatingPosition } from "../lib/uiHooks";
import { useContext, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { SettingsSectionActions } from "./SettingsSectionActions";
import { errorMessage } from "../lib/client";
import { splitFrontmatter } from "../lib/frontmatter";
import type { Skill } from "@scarlet/shared";
import { relTime } from "../lib/format";
import { useSkillsStore } from "../stores/skills";
import { useUiStore } from "../stores/ui";
import { Chip, EmptyState, ErrorState, Icon, Loading, Toggle, InlineError } from "../components/ui/primitives";
import { skillDisplayLabel } from "../components/agent/skillSuggestions";

const categories = ["Getting started", "Story and pacing", "Sound", "Picture and graphics", "Delivery", "Examples"];

function SkillMeta({ skill, name, reasons }: { skill: Skill; name: string; reasons?: string[] }) {
  const [expanded, setOpen] = useState(false);
  const open = expanded && !!reasons;
  useEffect(() => { if (!reasons) setOpen(false); }, [reasons]);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  usePopoverDismiss(open, container, trigger, () => setOpen(false));
  useFloatingPosition(open, container, panel, { clampTop: true });
  return <div ref={container} className="skill-meta">
    <span className="skill-date">{skill.version > 1 && `v${skill.version} · ${relTime(skill.updatedAt)}`}</span>
    {reasons && <button type="button" ref={trigger} aria-expanded={open} aria-controls={open ? id : undefined}
      aria-label={`${name} out of sync`} className="skill-sync-link" onClick={() => setOpen(!open)}>
      <Icon name="sync" size={12} /> Out of sync
    </button>}
    {open && <div id={id} ref={panel} role="region" aria-label="Skill sync details" className="skill-sync-details">
      {reasons.map((reason, i) => <div key={i}>{reason}</div>)}
    </div>}
  </div>;
}

export function SkillsPage() {
  const skills = useSkillsStore((s) => s.skills);
  const status = useSkillsStore((s) => s.status);
  const error = useSkillsStore((s) => s.error);
  const load = useSkillsStore((s) => s.load);
  const update = useSkillsStore((s) => s.update);
  const learnEnabled = useUiStore((s) => !!s.alphaFeatures.learnFromVideos);
  const [updateError, setUpdateError] = useState("");
  const [q, setQ] = useState("");

  useEffect(() => {
    if (status === "idle") void load();
  }, [status, load]);

  const query = q.toLowerCase();
  // Plain names ("Talking head"), as the suggestions above the message box show them; search also finds the /command.
  const labels = new Map(skills.map(s => [s.id, skillDisplayLabel(s)]));
  const warnings = skillSyncWarnings(useContext(SkillSyncContext), labels);
  const label = (s: Skill) => labels.get(s.id) ?? s.name;
  const filtered = skills.filter(s => label(s).toLowerCase().includes(query) || s.name.toLowerCase().includes(query) || s.description.toLowerCase().includes(query))
    .sort((a, b) => label(a).localeCompare(label(b)));

  const waiting = filtered.filter(s => s.conflicts?.length);
  const favorites = filtered.filter(s => s.favorite && !waiting.includes(s));
  const groups = new Map<string, Skill[]>([
    [waiting.some(s => s.conflicts?.some(c => c.learnSessionId)) ? "Changed in two places" : "Changed on two computers", waiting],
    ["Favorites", favorites],
    ...categories.map((category): [string, Skill[]] => [category, []]),
  ]);
  for (const skill of filtered) {
    if (skill.favorite || waiting.includes(skill)) continue;
    const category = splitFrontmatter(skill.content).frontmatter.category?.trim() || "Other skills";
    const group = groups.get(category);
    if (group) group.push(skill);
    else groups.set(category, [skill]);
  }

  if ((status === "idle" || status === "loading") && !skills.length) return <Loading label="Loading skills…" />;
  if (status === "error" && !skills.length) return <ErrorState body={error ?? undefined} onRetry={() => void load()} />;

  return (
    <section aria-label="Skills">
      <SettingsSectionActions>
        {learnEnabled && (
          <Link className="btn-ghost" to="/settings/learn/new">
            <Icon name="film" size={12} /> Learn from videos
          </Link>
        )}
        <Link className="btn-primary" to="/settings/skills/new">
          <Icon name="plus" size={12} /> New skill
        </Link>
      </SettingsSectionActions>
      <div className="skill-search relative">
        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-dim">
          <Icon name="search" />
        </span>
        <input className="field pl-9" placeholder="Search skills…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search skills" />
      </div>

      {warnings.general.map((reason, i) => <p key={i} role="status" className="mb-3 text-[13px] text-muted wrap-anywhere">
        <span className="text-warn">Skills out of sync</span> · {reason}
      </p>)}
      <InlineError>{updateError}</InlineError>
      {filtered.length === 0 && <EmptyState icon="stack" title="No skills match" />}

      {Array.from(groups, ([category, group]) => group.length > 0 && (
        <section key={category} aria-label={category} className="mb-7">
          <h3 className="text-[15px] leading-tight font-semibold tracking-[-.02em] mb-2.5">{category}</h3>
          <ul className="skill-list card divide-y divide-line/60">
            {group.map((s) => (
              <li key={s.id} className="skill-row">
                <Toggle
                  checked={s.enabled}
                  label={`${s.enabled ? "Disable" : "Enable"} ${label(s)}`}
                  onChange={(v) => {
                    setUpdateError("");
                    void update(s.id, { enabled: v }).catch(e => setUpdateError(`${label(s)}: ${errorMessage(e)}`));
                  }}
                />
                <Link to={`/settings/skills/${s.id}`} className="flex-1 min-w-0">
                  <div className="flex items-center flex-wrap gap-x-2 gap-y-0.5">
                    <span className={`skill-row-name wrap-anywhere ${s.enabled ? "text-fg" : "text-muted"}`}>{label(s)}</span>
                    {s.source?.startsWith("change:") && <Chip tone="neutral">from an applied edit</Chip>}
                  </div>
                  <div className="text-muted text-description leading-[1.45] line-clamp-2 wrap-anywhere">{s.description || "No description"}</div>
                </Link>
                <button
                  type="button"
                  className={`skill-star${s.favorite ? " is-favorite" : ""}`}
                  aria-label={s.favorite ? `Unfavorite ${label(s)}` : `Favorite ${label(s)}`}
                  aria-pressed={!!s.favorite}
                  title={s.favorite ? "Remove from favorites" : "Favorite skill"}
                  onClick={() => {
                    setUpdateError("");
                    void update(s.id, { favorite: !s.favorite }).catch(e => setUpdateError(`${label(s)}: ${errorMessage(e)}`));
                  }}
                >
                  <Icon name={s.favorite ? "star-filled" : "star"} size={14} />
                </button>
                <SkillMeta skill={s} name={label(s)} reasons={warnings.rows.get(s.id)} />
              </li>
            ))}
          </ul>
        </section>
      ))}
    </section>
  );
}
