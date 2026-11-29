import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { RESOLUTION_SHORT_SIDES, sizeForShortSide, type ProjectSettings } from "@scarlet/timeline";
import { errorMessage } from "../../lib/client";
import { useProjectStore } from "../../stores/project";
import { useStyleGuidesStore } from "../../stores/styleGuides";
import { useUiStore } from "../../stores/ui";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { ConfirmDialog, Drawer, Field, InlineError, Spinner } from "../ui/primitives";

const ASPECTS: Array<{ value: Exclude<ProjectSettings["aspect"], "custom">; label: string }> = [
  { value: "16:9", label: "16:9 landscape" },
  { value: "9:16", label: "9:16 vertical" },
  { value: "1:1", label: "1:1 square" },
  { value: "4:5", label: "4:5 portrait" },
];
const FPS_OPTIONS = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60];
const fpsLabel = (fps: number) => `${Number(fps.toFixed(3))} fps`;
const resolutionName = (shortSide: number) =>
  shortSide === 4320 ? "8K" : shortSide === 2160 ? "4K" : `${shortSide}p`;

export function ProjectSettingsDrawer({ onDeleted }: { onDeleted: () => void }) {
  const navigate = useNavigate();
  const open = useUiStore((s) => s.projectSettingsOpen);
  const setOpen = useUiStore((s) => s.setProjectSettingsOpen);
  const project = useProjectStore(s => open ? s.current?.project : undefined);
  const branches = useProjectStore(s => open ? s.current?.branches : undefined);
  const updateProject = useProjectStore((s) => s.updateProject);
  const loadBranches = useProjectStore((s) => s.loadBranches);
  const switchBranch = useProjectStore((s) => s.switchBranch);
  const deleteProject = useProjectStore((s) => s.deleteProject);
  const styleGuides = useStyleGuidesStore((s) => s.styleGuides);
  const [name, setName] = useState("");
  // Unset until the editor picks one: a format matched to the first clip while the drawer is open shows, and a Save
  // that only renames doesn't put the old format back.
  const [pickedFps, setFps] = useState<number>();
  const [pickedAspect, setAspect] = useState<ProjectSettings["aspect"]>();
  const [pickedShortSide, setShortSide] = useState<number>();
  const [newBranchOpen, setNewBranchOpen] = useState(false);
  const [newBranchName, setNewBranchName] = useState("");
  const [newBranchAspect, setNewBranchAspect] = useState<Exclude<ProjectSettings["aspect"], "custom">>("9:16");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);

  // The form starts from the project when the drawer opens or switches branches. A save that fails puts the project's
  // name back in the store, which must not take what was typed, or the reason it failed, with it.
  useEffect(() => {
    if (project) {
      setName(project.name);
      setFps(undefined);
      setAspect(undefined);
      setShortSide(undefined);
      setNewBranchOpen(false);
      setNewBranchName("");
      setNewBranchAspect(project.settings.aspect === "9:16" ? "16:9" : "9:16");
      setErr(null);
      void loadBranches().catch(() => {});
    }
  }, [project?.id, project?.branch]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!project) return null;
  const settings = project.settings;
  // A rate picked that reads the same as the project's is the project's own: the first clip can match the project to
  // its footage while the drawer is open.
  const fps = pickedFps === undefined || fpsLabel(pickedFps) === fpsLabel(settings.fps) ? settings.fps : pickedFps;
  const aspect = pickedAspect ?? settings.aspect;
  const projectShortSide = Math.min(settings.width, settings.height);
  const activeShortSide = pickedShortSide ?? projectShortSide;

  const targetSize = aspect === settings.aspect && pickedShortSide === undefined
    ? { width: settings.width, height: settings.height }
    : sizeForShortSide(aspect, activeShortSide) ?? { width: settings.width, height: settings.height };

  const sizeChanged = aspect !== settings.aspect || targetSize.width !== settings.width || targetSize.height !== settings.height;
  const renderAffecting = fps !== settings.fps || sizeChanged;

  const aspectOptions: Array<{ value: ProjectSettings["aspect"]; label: string }> = ASPECTS.map(a => {
    const size = settings.aspect === a.value && pickedShortSide === undefined
      ? settings
      : sizeForShortSide(a.value, activeShortSide) ?? settings;
    return { value: a.value, label: `${a.label} · ${size.width}×${size.height}` };
  });
  if (settings.aspect === "custom") {
    aspectOptions.push({ value: "custom", label: `Custom · ${settings.width}×${settings.height}` });
  }
  const aspectValueLabel = aspect === "custom"
    ? `Custom · ${settings.width}×${settings.height}`
    : ASPECTS.find(a => a.value === aspect)?.label ?? aspect;

  const resolutionTiers = [...new Set([...RESOLUTION_SHORT_SIDES, activeShortSide])].sort((a, b) => b - a);
  const resolutionOptions = resolutionTiers.map(s => {
    const size = aspect === settings.aspect && s === projectShortSide
      ? settings
      : sizeForShortSide(aspect, s) ?? settings;
    return { value: s, label: `${resolutionName(s)} · ${size.width}×${size.height}` };
  });

  // The drawer stays until its save settles, as Cancel does: closed while it runs, a failure would have nowhere to show,
  // and the name in the header would go back to the old one without a word.
  const close = () => { if (!busy) setOpen(false); };

  return (
    <Drawer open={open} onClose={close} title="Project settings">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setErr(null);
          try {
            const nextSettings: Partial<ProjectSettings> = {
              ...(fps !== project.settings.fps && { fps }),
              ...(sizeChanged && { aspect, width: targetSize.width, height: targetSize.height }),
            };
            await updateProject({
              name: name.trim() || project.name,
              ...(Object.keys(nextSettings).length > 0 && { settings: nextSettings }),
            });
            setOpen(false);
          } catch (e2) {
            setErr(errorMessage(e2));
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field label="Name" htmlFor="ps-name">
          <input id="ps-name" className="field" value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        {project.head && (
          <Field label="Branch" htmlFor="ps-branch">
            <div className="flex items-center gap-2">
              <div className="flex-1 min-w-0">
                <PreferenceSelect
                  id="ps-branch"
                  value={project.branch ?? "main"}
                  disabled={busy}
                  onChange={async (targetBranch) => {
                    if (targetBranch === (project.branch ?? "main")) return;
                    setBusy(true);
                    setErr(null);
                    try {
                      await switchBranch(targetBranch);
                    } catch (e2) {
                      setErr(errorMessage(e2));
                    } finally {
                      setBusy(false);
                    }
                  }}
                  options={(branches?.length ? branches : [{ name: project.branch ?? "main", head: project.head, settings }]).map(b => {
                    const fmt = b.settings ? `${b.settings.aspect} · ${b.settings.width}×${b.settings.height}` : undefined;
                    return { value: b.name, label: fmt ? `${b.name} (${fmt})` : b.name };
                  })}
                />
              </div>
              <button
                type="button"
                className="btn-ghost shrink-0"
                disabled={busy}
                onClick={() => { setNewBranchOpen(v => !v); setErr(null); }}
              >
                {newBranchOpen ? "Cancel" : "New"}
              </button>
            </div>
            {newBranchOpen && (
              <div className="mt-2 p-2.5 rounded-md border border-line bg-surface/50 space-y-2">
                <input
                  id="ps-new-branch-name"
                  className="field"
                  placeholder="Branch name (e.g. Shorts)"
                  value={newBranchName}
                  disabled={busy}
                  onChange={(e) => setNewBranchName(e.target.value)}
                />
                <div className="flex items-center gap-2">
                  <div className="flex-1 min-w-0">
                    <PreferenceSelect
                      id="ps-new-branch-aspect"
                      value={newBranchAspect}
                      disabled={busy}
                      onChange={setNewBranchAspect}
                      options={ASPECTS.map(a => {
                        const sz = sizeForShortSide(a.value, projectShortSide) ?? settings;
                        return { value: a.value, label: `${a.label} · ${sz.width}×${sz.height}` };
                      })}
                    />
                  </div>
                  <button
                    type="button"
                    className="btn-primary shrink-0"
                    disabled={busy || !newBranchName.trim()}
                    onClick={async () => {
                      const trimmed = newBranchName.trim();
                      if (!trimmed || !project.head) return;
                      setBusy(true);
                      setErr(null);
                      try {
                        await switchBranch(trimmed, { from: project.head, settings: { aspect: newBranchAspect } });
                        setNewBranchOpen(false);
                        setNewBranchName("");
                      } catch (e2) {
                        setErr(errorMessage(e2));
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    {busy && <Spinner className="size-3" />}Create
                  </button>
                </div>
              </div>
            )}
          </Field>
        )}
        <Field label="Frame rate" htmlFor="ps-fps">
          {/* A project matched to footage keeps the footage's exact rate (30000/1001 for 29.97), which stands in for the
              preset that reads the same: two "29.97 fps" rows would move the project off its footage's rate. */}
          <PreferenceSelect id="ps-fps" value={fps} onChange={setFps}
            options={[...FPS_OPTIONS.filter(v => fpsLabel(v) !== fpsLabel(settings.fps)), settings.fps].sort((a, b) => a - b)
              .map(value => ({ value, label: fpsLabel(value) }))} />
        </Field>
        <Field label="Aspect" htmlFor="ps-aspect">
          <PreferenceSelect id="ps-aspect" value={aspect} valueLabel={aspectValueLabel} onChange={setAspect} options={aspectOptions} />
        </Field>
        {aspect !== "custom" && (
          <Field label="Resolution" htmlFor="ps-resolution">
            <PreferenceSelect
              id="ps-resolution"
              value={activeShortSide}
              onChange={(s) => setShortSide(s === projectShortSide ? undefined : s)}
              options={resolutionOptions}
            />
          </Field>
        )}
        {renderAffecting && (
          <div className="rounded-md border border-warn/40 bg-warn/5 text-warn text-[12px] p-2 mb-3">
            Changing frame rate, aspect, or resolution invalidates existing renders. Previews will re-render on next use.
          </div>
        )}
        <InlineError>{err}</InlineError>
        <div className="flex justify-end gap-2 mt-2">
          <button type="button" className="btn-ghost" disabled={busy} onClick={close}>
            Cancel
          </button>
          <button type="submit" className="btn-primary" disabled={busy}>
            {busy && <Spinner className="size-3" />}Save
          </button>
        </div>
      </form>
      <div className="mt-6 pt-4 border-t border-line">
        <div className="eyebrow mb-2">Visual style</div>
        {(() => {
          const defaultGuide = styleGuides.find(g => g.isDefault);
          const openStyleGuides = (path: string) => {
            if (busy) return;
            setOpen(false);
            navigate(path);
          };
          return (
            <>
              {project.styleGuide && (
                <p className="text-fg text-[12.5px] mb-1.5">
                  Project guide: <span className="font-medium">{project.styleGuide.name}</span>
                </p>
              )}
              {defaultGuide ? (
                <p className="text-muted text-[12.5px] mb-2">
                  Default style <span className="font-mono text-fg">@{defaultGuide.name}</span>
                  {defaultGuide.description ? ` — ${defaultGuide.description}` : ""}. Applies to captions, lower thirds, callout boxes, and graphics; type <span className="font-mono text-fg">@name</span> in chat to switch.
                </p>
              ) : styleGuides.length > 0 ? (
                <p className="text-muted text-[12.5px] mb-2">
                  Type <span className="font-mono text-fg">@name</span> in chat to apply a style guide to captions, lower thirds, callout boxes, and graphics, or mark one as Default.
                </p>
              ) : (
                <p className="text-muted text-[12.5px] mb-2">
                  Describe fonts, colors, and layouts once for captions, lower thirds, callout boxes, and graphics across your projects.
                </p>
              )}
              <button
                type="button"
                className="btn-ghost"
                disabled={busy}
                onClick={() => openStyleGuides(styleGuides.length > 0 ? "/settings/style-guides" : "/settings/style-guides/new")}
              >
                {styleGuides.length > 0 ? "Manage style guides" : "Create a style guide"}
              </button>
            </>
          );
        })()}
      </div>
      <div className="mt-6 pt-4 border-t border-line">
        <div className="eyebrow mb-2">Danger zone</div>
        <p className="text-muted mb-2">Moving to Trash hides the project for 30 days. Restore it from the Projects page with everything in it; after 30 days it is deleted for good.</p>
        <button className="btn-danger" onClick={() => setConfirm(true)}>
          Move to Trash
        </button>
      </div>
      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title={`Move “${project.name}” to Trash?`}
        body="It stays in Trash for 30 days with all its versions, history and footage, and can be restored from the Projects page. After that it's deleted for good."
        confirmLabel="Move to Trash"
        danger
        onConfirm={async () => {
          await deleteProject(project.id);
          setOpen(false);
          onDeleted();
        }}
      />
    </Drawer>
  );
}
