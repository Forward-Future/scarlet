import { useEffect, useId, useMemo, useRef, useState } from "react";
import { usePopupState } from "../../lib/pageVisibility";
import { isProjectEditTask } from "@scarlet/shared";
import { sizeForShortSide, type ProjectSettings } from "@scarlet/timeline";
import { errorMessage } from "../../lib/client";
import { isComposing } from "../../lib/hotkeys";
import { player } from "../../lib/player";
import { isWorkingTask } from "../../lib/taskRun";
import { StepMark } from "../review/RunBundle";
import { draftOwnerKey } from "../../stores/draftParts";
import { useProjectStore } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { ConfirmDialog, Field, Icon, InlineError, Modal, Spinner } from "../ui/primitives";

type PresetAspect = Exclude<ProjectSettings["aspect"], "custom">;

const SHAPES: Array<{ value: PresetAspect; title: string; subtitle: string; boxW: number; boxH: number }> = [
  { value: "9:16", title: "9:16", subtitle: "Vertical", boxW: 15, boxH: 26 },
  { value: "16:9", title: "16:9", subtitle: "Landscape", boxW: 28, boxH: 16 },
  { value: "1:1", title: "1:1", subtitle: "Square", boxW: 20, boxH: 20 },
  { value: "4:5", title: "4:5", subtitle: "Portrait", boxW: 18, boxH: 22 },
];

/** Show the default engine branch name as plain English ("Main"). */
export function versionDisplayName(name?: string | null): string {
  if (!name || name === "main") return "Main";
  return name;
}

/**
 * Only the box for new edits stays when the open mix changes. A message being spoken in another box would go with it,
 * so the press waits, as Back does.
 */
export function mixWaitsForVoice(projectId: string): boolean {
  const { speaking, draftOwner } = useUiStore.getState();
  return speaking && draftOwner !== draftOwnerKey(projectId);
}

/** Tiny proportional frame outline for an aspect ratio. */
export function AspectGlyph({ aspect, size = 14 }: { aspect?: ProjectSettings["aspect"]; size?: number }) {
  const [x, y, w, h] = aspect === "9:16"
    ? [4.5, 1.75, 7, 12.5]
    : aspect === "1:1"
      ? [3, 3, 10, 10]
      : aspect === "4:5"
        ? [3.5, 2.25, 9, 11.5]
        : [1.75, 4, 12.5, 8];
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden>
      <rect x={x} y={y} width={w} height={h} rx="1.5" />
    </svg>
  );
}

/**
 * Quiet version switcher over the video player: lets editors spin off independent versions
 * (such as a vertical 9:16 Short from a widescreen Main edit), switch between them in one click,
 * and rename or delete them cleanly.
 */
export function VersionSwitcher({ onSwitched }: { onSwitched?: () => void }) {
  const project = useProjectStore(s => s.current?.project);
  const branches = useProjectStore(s => s.current?.branches);
  const loadBranches = useProjectStore(s => s.loadBranches);
  const switchBranch = useProjectStore(s => s.switchBranch);
  const renameBranch = useProjectStore(s => s.renameBranch);
  const deleteBranch = useProjectStore(s => s.deleteBranch);
  const tasks = useProjectStore(s => s.current?.tasks);
  const editingPaused = useProjectStore(s => s.current?.project.editingPaused);

  const [menuOpen, setMenuOpen] = usePopupState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [menuErr, setMenuErr] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ current: string; draft: string } | null>(null);
  const [deleting, setDeleting] = useState<{ name: string; branchId?: string } | null>(null);
  const [helpHover, setHelpHover] = useState(false);
  const [helpFocus, setHelpFocus] = useState(false);
  const [helpPinned, setHelpPinned] = useState(false);

  const anchorRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const helpBtnRef = useRef<HTMLButtonElement>(null);
  const helpTipRef = useRef<HTMLDivElement>(null);
  const helpPointerDownRef = useRef(false);
  const helpTipId = useId();
  const helpOpen = helpHover || helpFocus || helpPinned;

  const activeName = project?.branch ?? "main";
  const settings = project?.settings;

  const list = useMemo(() => {
    const raw = branches?.length
      ? branches
      : project ? [{ name: activeName, branchId: project.branchId, head: project.head, settings: project.settings }] : [];
    return [...raw].sort((a, b) => {
      if (a.name === "main" && b.name !== "main") return -1;
      if (b.name === "main" && a.name !== "main") return 1;
      return a.name.localeCompare(b.name);
    });
  }, [branches, project, activeName]);

  // Only active editing counts here. Paused requests and those waiting for an answer stay quiet.
  const editingBranches = useMemo(() => {
    const names = new Set<string>();
    if (editingPaused) return names;
    for (const task of tasks ?? []) {
      if (isProjectEditTask(task) && isWorkingTask(task.state)) names.add(task.context.branch ?? "main");
    }
    return names;
  }, [tasks, editingPaused]);

  useEffect(() => {
    if (!menuOpen) {
      setRenaming(null);
      setMenuErr(null);
      setHelpHover(false);
      setHelpFocus(false);
      setHelpPinned(false);
      return;
    }
    void loadBranches().catch(() => {});
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!anchorRef.current?.contains(target)) {
        setMenuOpen(false);
        return;
      }
      if (!helpBtnRef.current?.contains(target) && !helpTipRef.current?.contains(target)) {
        setHelpPinned(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isComposing(e)) return;
      if (renaming) {
        e.stopPropagation();
        setRenaming(null);
        setMenuErr(null);
        return;
      }
      if (helpOpen) {
        e.stopPropagation();
        setHelpHover(false);
        setHelpFocus(false);
        setHelpPinned(false);
        return;
      }
      setMenuOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen, renaming, helpOpen, loadBranches]);

  useEffect(() => {
    if (renaming) {
      requestAnimationFrame(() => {
        renameInputRef.current?.focus();
        renameInputRef.current?.select();
      });
    }
  }, [renaming?.current]); // eslint-disable-line react-hooks/exhaustive-deps

  // The video that loaded in the project is its first version: there's no need to wait for an edit.
  if (!project || !settings) return null;

  const activeLabel = versionDisplayName(activeName);
  const otherMixes = [...editingBranches].filter(name => name !== activeName).map(versionDisplayName);
  const activity = otherMixes.length ? `Scarlet is editing ${otherMixes.join(", ")}` : "";
  const aspectTag = settings.aspect === "custom" ? `${settings.width}×${settings.height}` : settings.aspect;

  const handleSelect = async (name: string) => {
    if (busy || name === activeName || mixWaitsForVoice(project.id)) {
      setMenuOpen(false);
      return;
    }
    setBusy(true);
    setMenuErr(null);
    player.pause();
    try {
      await switchBranch(name);
      setMenuOpen(false);
      onSwitched?.();
    } catch (e) {
      setMenuErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const handleRenameSubmit = async () => {
    if (!renaming || busy) return;
    const trimmed = renaming.draft.trim();
    if (!trimmed) {
      setMenuErr("Enter a name for this mix.");
      return;
    }
    if (trimmed === renaming.current || (renaming.current === "main" && trimmed === "Main")) {
      setRenaming(null);
      setMenuErr(null);
      return;
    }
    setBusy(true);
    setMenuErr(null);
    try {
      await renameBranch(renaming.current, trimmed);
      setRenaming(null);
    } catch (e) {
      setMenuErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div ref={anchorRef} className="version-switcher">
        <button
          ref={triggerRef}
          type="button"
          className="version-pill"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={`Mix: ${activeLabel}, ${aspectTag}${activity ? `. ${activity}` : ""}`}
          title={`${activeLabel} · ${aspectTag}\n${activity || "Switch mix or create a new one"}`}
          onClick={() => setMenuOpen(v => !v)}
        >
          <span className="version-pill-icon"><AspectGlyph aspect={settings.aspect} size={14} /></span>
          <span className="version-pill-name">{activeLabel}</span>
          {activity && <StepMark state="working" />}
          <span className={`version-pill-chev${menuOpen ? " is-open" : ""}`}><Icon name="down" size={11} /></span>
        </button>

        {menuOpen && (
          <div className="version-menu" role="menu" aria-label="Mixes">
            <div className="version-menu-head">
              <span className="version-menu-title">
                <span className="eyebrow">Mixes</span>
                <button
                  ref={helpBtnRef}
                  type="button"
                  className="version-help-btn"
                  aria-label="What is a mix?"
                  aria-expanded={helpOpen}
                  aria-describedby={helpOpen ? helpTipId : undefined}
                  onPointerEnter={e => { if (e.pointerType !== "touch") setHelpHover(true); }}
                  onPointerLeave={() => setHelpHover(false)}
                  onPointerDown={() => { helpPointerDownRef.current = true; }}
                  onFocus={() => {
                    if (!helpPointerDownRef.current) setHelpFocus(true);
                    helpPointerDownRef.current = false;
                  }}
                  onBlur={() => {
                    setHelpFocus(false);
                    setHelpPinned(false);
                  }}
                  onClick={e => {
                    e.stopPropagation();
                    setHelpPinned(v => {
                      const next = !v;
                      if (!next) setHelpHover(false);
                      return next;
                    });
                  }}
                >
                  <Icon name="help" size={12} />
                </button>
              </span>
              {list.length > 1 && <span className="version-menu-count tnum">{list.length}</span>}
              {helpOpen && (
                <div
                  ref={helpTipRef}
                  id={helpTipId}
                  role="tooltip"
                  className="version-help-tip"
                  data-pinned={helpPinned || undefined}
                >
                  <span className="version-help-tip-title">What is a mix?</span>
                  <span>
                    A separate edit inside the same project — like a vertical Short or social clips from a widescreen Main edit. Each mix has its own shape, timeline, and chat; your footage, transcripts, and styles stay shared.
                  </span>
                </div>
              )}
            </div>
            <div className="version-menu-list">
              {list.map(item => {
                const isActive = item.name === activeName;
                const displayName = versionDisplayName(item.name);
                const fmt = item.settings ?? settings;
                const detail = `${fmt.aspect === "custom" ? "Custom" : fmt.aspect} · ${fmt.width}×${fmt.height}`;
                const isEditing = renaming?.current === item.name;
                return (
                  <div key={item.name} className="version-row" data-active={isActive || undefined}>
                    {isEditing ? (
                      <form
                        className="version-rename-form"
                        onSubmit={e => { e.preventDefault(); void handleRenameSubmit(); }}
                      >
                        <input
                          ref={renameInputRef}
                          className="field version-rename-input"
                          value={renaming.draft}
                          disabled={busy}
                          aria-label="Mix name"
                          onChange={e => setRenaming({ current: item.name, draft: e.target.value })}
                        />
                        <button type="submit" className="btn-icon version-row-btn" disabled={busy} aria-label="Save name" title="Save">
                          <Icon name="check" size={13} />
                        </button>
                        <button type="button" className="btn-icon version-row-btn" disabled={busy} aria-label="Cancel rename" title="Cancel"
                          onClick={() => { setRenaming(null); setMenuErr(null); }}>
                          <Icon name="x" size={13} />
                        </button>
                      </form>
                    ) : (
                      <>
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={isActive}
                          className="version-row-select"
                          disabled={busy}
                          onClick={() => void handleSelect(item.name)}
                        >
                          <span className="version-row-glyph"><AspectGlyph aspect={fmt.aspect} size={15} /></span>
                          <span className="version-row-text">
                            <span className="version-row-name">{displayName}</span>
                            <span className="version-row-detail tnum">{detail}</span>
                          </span>
                          {editingBranches.has(item.name) && (
                            <span className="version-row-editing" title="Scarlet is editing this mix">
                              <StepMark state="working" />
                              <span>Editing</span>
                            </span>
                          )}
                          {isActive && <span className="version-row-check"><Icon name="check" size={13} /></span>}
                        </button>
                        <div className="version-row-actions">
                          <button
                            type="button"
                            className="btn-icon version-row-btn"
                            disabled={busy}
                            aria-label={`Rename ${displayName}`}
                            title="Rename"
                            onClick={e => {
                              e.stopPropagation();
                              setMenuErr(null);
                              setRenaming({ current: item.name, draft: item.name === "main" ? "Main" : item.name });
                            }}
                          >
                            <Icon name="pencil" size={12} />
                          </button>
                          {list.length > 1 && (
                            <button
                              type="button"
                              className="btn-icon version-row-btn is-danger"
                              disabled={busy}
                              aria-label={`Delete ${displayName}`}
                              title="Delete"
                              onClick={e => {
                                e.stopPropagation();
                                setMenuOpen(false);
                                if (isActive && mixWaitsForVoice(project.id)) return;
                                setDeleting({ name: item.name, branchId: item.branchId });
                              }}
                            >
                              <Icon name="trash" size={12} />
                            </button>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
            {menuErr && <div className="px-2.5 pt-1"><InlineError>{menuErr}</InlineError></div>}
            <div role="separator" className="version-menu-sep" />
            <button
              type="button"
              role="menuitem"
              className="version-new-btn"
              disabled={busy}
              onClick={() => {
                setMenuOpen(false);
                if (!mixWaitsForVoice(project.id)) setCreateOpen(true);
              }}
            >
              <Icon name="plus" size={13} />
              <span>New mix…</span>
            </button>
          </div>
        )}
      </div>

      <NewVersionModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={() => {
          setCreateOpen(false);
          onSwitched?.();
        }}
      />

      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title={deleting ? `Delete “${versionDisplayName(deleting.name)}”?` : ""}
        body={deleting ? `This removes the “${versionDisplayName(deleting.name)}” mix and its timeline edits. Your other mixes and imported footage stay untouched.` : ""}
        confirmLabel="Delete mix"
        danger
        onConfirm={async () => {
          if (!deleting) return;
          // Another mix takes nothing on screen with it.
          const open = deleting.name === activeName;
          if (open) player.pause();
          await deleteBranch(deleting.name, deleting.branchId);
          if (open) onSwitched?.();
        }}
      />
    </>
  );
}

export function NewVersionModal({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const project = useProjectStore(s => open ? s.current?.project : undefined);
  const switchBranch = useProjectStore(s => s.switchBranch);
  const [name, setName] = useState("");
  const [aspect, setAspect] = useState<PresetAspect>("9:16");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open || !project) return;
    setName("");
    setAspect(project.settings.aspect === "9:16" ? "16:9" : "9:16");
    setErr(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [open, project?.id, project?.branch]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!open || !project) return null;

  const currentLabel = versionDisplayName(project.branch);
  const shortSide = Math.min(project.settings.width, project.settings.height);
  const placeholder = project.settings.aspect === "9:16"
    ? "e.g. YouTube, Landscape, Extended"
    : "e.g. Shorts, Reels, 60-second cut";

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setErr(null);
    player.pause();
    try {
      // Before the first edit there's no saved version to name, so it starts from the one open now: the footage.
      await switchBranch(trimmed, { from: project.head ?? null, settings: { aspect } });
      onCreated();
    } catch (e2) {
      setErr(errorMessage(e2));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => { if (!busy) onClose(); }}
      title="New mix"
      width={460}
      footer={
        <>
          <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            form="new-version-form"
            className="btn-primary"
            disabled={busy || !name.trim()}
          >
            {busy && <Spinner className="size-3" />}
            Create mix
          </button>
        </>
      }
    >
      <p className="text-muted text-[12.5px] leading-relaxed mb-4 [overflow-wrap:anywhere]">
        Starts from your current <span className="text-fg font-medium">{currentLabel}</span> mix with its own shape and timeline. Footage, transcripts, and styles stay shared.
      </p>
      <form id="new-version-form" onSubmit={e => void handleSubmit(e)}>
        <Field label="Name" htmlFor="new-version-name">
          <input
            ref={inputRef}
            id="new-version-name"
            className="field"
            placeholder={placeholder}
            value={name}
            disabled={busy}
            onChange={e => setName(e.target.value)}
          />
        </Field>
        <Field label="Video shape">
          <div className="version-shape-grid" role="radiogroup" aria-label="Video shape">
            {SHAPES.map(shape => {
              const sz = sizeForShortSide(shape.value, shortSide) ?? project.settings;
              const selected = aspect === shape.value;
              return (
                <button
                  key={shape.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={busy}
                  className="version-shape-card"
                  data-selected={selected || undefined}
                  onClick={() => setAspect(shape.value)}
                >
                  <span className="version-shape-preview" aria-hidden>
                    <span className="version-shape-box" style={{ width: shape.boxW, height: shape.boxH }} />
                  </span>
                  <span className="version-shape-ratio">{shape.title}</span>
                  <span className="version-shape-label">{shape.subtitle}</span>
                  <span className="version-shape-size tnum">{sz.width}×{sz.height}</span>
                </button>
              );
            })}
          </div>
        </Field>
        <InlineError>{err}</InlineError>
      </form>
    </Modal>
  );
}
