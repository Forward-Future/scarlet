import { useLayoutEffect, useRef, useState } from "react";
import type { SkillCommand } from "../../stores/skills";
import { Icon } from "../ui/primitives";
import { skillDisplayLabel } from "./skillSuggestions";

interface SuggestedSkillsProps {
  skills: readonly SkillCommand[];
  totalSkills: number;
  onPick(skill: SkillCommand): void;
  onBrowseAll(): void;
  onDismiss(): void;
}

/**
 * Quiet starter skill pills above the message box for first-time editors who haven't used Scarlet yet.
 * Picking one puts `/name ` into the box ready to send or customize; "All skills" opens the `/` list.
 * They keep to one row: as many pills as fit, then "All skills", so nothing wraps under the ×.
 */
export function SuggestedSkills({ skills, totalSkills, onPick, onBrowseAll, onDismiss }: SuggestedSkillsProps) {
  const listRef = useRef<HTMLDivElement>(null);
  // How many pills fit, measured for this list of skills; until then every pill renders so it can be measured.
  const [fit, setFit] = useState<{ skills: readonly SkillCommand[]; count: number } | null>(null);
  const shown = fit?.skills === skills ? fit.count : skills.length;

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === "undefined") return;
    const widths = new Map<string, number>();
    const measure = () => {
      // Every pill renders at its natural width before the first fit, so measure each one once.
      for (const pill of list.querySelectorAll<HTMLElement>(".composer-suggestion")) {
        const id = pill.dataset.skillId;
        if (id && !widths.has(id)) widths.set(id, pill.getBoundingClientRect().width);
      }
      if (!list.clientWidth) return;
      const gap = parseFloat(getComputedStyle(list).columnGap) || 0;
      const all = list.querySelector<HTMLElement>(".composer-suggestions-all");
      let room = list.clientWidth - (all ? all.getBoundingClientRect().width + gap : 0);
      let count = 0;
      for (const skill of skills) {
        const width = widths.get(skill.id);
        if (width === undefined || width > room) break;
        room -= width + gap;
        count++;
      }
      setFit({ skills, count: Math.max(1, count) });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    return () => observer.disconnect();
  }, [skills]);

  if (!skills.length) return null;
  const visible = skills.slice(0, shown);
  return (
    <section className="composer-suggestions" aria-label="Suggested skills to try">
      <div ref={listRef} className="composer-suggestions-list" data-tight={shown === 1 && skills.length > 1 ? "" : undefined}>
        {visible.map(skill => (
          <button
            key={skill.id}
            type="button"
            className="composer-suggestion"
            data-skill-id={skill.id}
            title={skill.description ? `/${skill.name} — ${skill.description}` : `Try /${skill.name}`}
            onClick={() => onPick(skill)}
          >
            {skillDisplayLabel(skill)}
          </button>
        ))}
        {totalSkills > 0 && (
          <button
            type="button"
            className="composer-suggestions-all"
            title="Browse all skills (/)"
            onClick={onBrowseAll}
          >
            All skills
            <Icon name="chevron" size={11} />
          </button>
        )}
      </div>
      <button
        type="button"
        className="composer-suggestions-dismiss"
        aria-label="Dismiss skill suggestions"
        title="Dismiss suggestions"
        onClick={onDismiss}
      >
        <Icon name="x" size={11} />
      </button>
    </section>
  );
}
