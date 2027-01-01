import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { RESOLUTION_SHORT_SIDES, sizeForShortSide, type Project, type ProjectSettings } from "@scarlet/timeline";
import { activeDevice, errorMessage } from "../../lib/client";
import { useBeforeUnloadGuard } from "../../lib/uiHooks";
import { removeCachedProject, useDeviceList } from "../../lib/linkedDevices";
import { useProjectStore } from "../../stores/project";
import { closeTrashedTab, PROJECT_TRASHED, tabKey } from "../../stores/projectTabs";
import { useStyleGuidesStore } from "../../stores/styleGuides";
import { useUiStore } from "../../stores/ui";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { ConfirmDialog, DotList, Drawer, Field, Icon, InlineError, Spinner } from "../ui/primitives";
import { SyncStatus } from "../ui/SyncStatus";
import { versionDisplayName } from "./VersionSwitcher";
import { announceProjectTrashed } from "./TrashUndo";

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

export function ProjectSettingsDrawer() {
  const open = useUiStore((s) => s.projectSettingsOpen);
  const project = useProjectStore(s => open ? s.current?.project : undefined);
  // A different project starts a fresh form. Updates to this one (even a failed save)
  // must leave the editor's draft and any error intact.
  return project ? <OpenProjectSettings key={project.id} project={project} /> : null;
}

function OpenProjectSettings({ project }: { project: Project }) {
  const navigate = useNavigate();
  const setOpen = useUiStore((s) => s.setProjectSettingsOpen);
  const branches = useProjectStore(s => s.current?.branches);
  const updateProject = useProjectStore((s) => s.updateProject);
  const deleteProject = useProjectStore((s) => s.deleteProject);
  const styleGuides = useStyleGuidesStore((s) => s.styleGuides);
  const { view: devices } = useDeviceList();
  // Unset until the editor types one: a name the project is given elsewhere while the drawer is open shows, and a Save
  // that only changes the format doesn't put the old name back.
  const [typedName, setName] = useState<string>();
  const name = typedName ?? project.name;
  // Unset until the editor picks one: a format matched to the first clip while the drawer is open shows, and a Save
  // that only renames doesn't put the old format back.
  const [pickedFps, setFps] = useState<number>();
  const [pickedAspect, setAspect] = useState<ProjectSettings["aspect"]>();
  const [pickedShortSide, setShortSide] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  // The format is matched to the footage, so its fields are folded behind More options (the editor's decision,
  // 2026-11-28); the name is the one thing set by hand here.
  const [moreOpen, setMoreOpen] = useState(false);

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
  useBeforeUnloadGuard(!busy && (renderAffecting || name.trim() !== project.name));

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

  // The project's own size stays listed after another is picked, as its frame rate does, so it can be picked again.
  const resolutionTiers = [...new Set([...RESOLUTION_SHORT_SIDES, projectShortSide, activeShortSide])].sort((a, b) => b - a);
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
    <Drawer open onClose={close} title="Project settings">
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
        <details className="mb-3" open={moreOpen} onToggle={e => setMoreOpen(e.currentTarget.open)}>
          <summary className="fold text-xs">
            <Icon name="chevron" size={12} />
            <span className="min-w-0">
              <strong className="font-medium">More options</strong>
              <span className="ml-2 text-muted tnum">
                <DotList items={[aspect === "custom" ? "Custom" : aspect, `${targetSize.width}×${targetSize.height}`, fpsLabel(fps)]} />
              </span>
            </span>
          </summary>
          <div className="mt-4">
            {((branches?.length ?? 0) > 1 || (project.branch && project.branch !== "main")) && (
              <p className="text-muted text-[12px] mb-3 [overflow-wrap:anywhere]">
                Format settings below apply to the <span className="text-fg font-medium">{versionDisplayName(project.branch)}</span> mix.
              </p>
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
                Scarlet prepares the video again the next time it plays.
              </div>
            )}
          </div>
        </details>
        <InlineError>{err}</InlineError>
        <div className="flex justify-end gap-2 mt-5">
          <button type="button" className="btn-ghost" disabled={busy} onClick={close}>
            Cancel
          </button>
          <button type="submit" className="btn-primary" disabled={busy}>
            {busy && <Spinner className="size-3" />}Save
          </button>
        </div>
      </form>
      <div className="mt-6 pt-4 border-t border-line">
        {(() => {
          const defaultGuide = styleGuides.find(g => g.isDefault);
          const openStyleGuides = (path: string) => {
            if (busy) return;
            setOpen(false);
            navigate(path);
          };
          return (
            <>
              <div className="flex items-center justify-between gap-2 mb-2">
                <div className="eyebrow">Style</div>
                {defaultGuide && !project.styleGuide && (
                  <SyncStatus query={{ devices, kinds: ["style"], itemId: defaultGuide.id, peerId: activeDevice || undefined, remoteHost: !!activeDevice }} />
                )}
              </div>
              {project.styleGuide && (
                <p className="text-fg text-description mb-1.5 [overflow-wrap:anywhere]">
                  Project style: <span className="font-medium">{project.styleGuide.name}</span>
                </p>
              )}
              {defaultGuide ? (
                <p className="text-muted text-description mb-3 [overflow-wrap:anywhere]">
                  Default style <span className="font-mono text-fg">@{defaultGuide.name}</span>
                  {defaultGuide.description ? ` — ${defaultGuide.description}` : ""}. Applies to captions, graphics, transitions, sounds, and color; type <span className="font-mono text-fg">@name</span> in chat to switch.
                </p>
              ) : styleGuides.length > 0 ? (
                <p className="text-muted text-description mb-3">
                  Type <span className="font-mono text-fg">@name</span> in chat to apply a style to captions, graphics, transitions, sounds, and color, or mark one as Default.
                </p>
              ) : (
                <p className="text-muted text-description mb-3">
                  Set up captions, graphics, transitions, sounds, and color once to reuse across your projects.
                </p>
              )}
              <button
                type="button"
                className="btn-ghost"
                disabled={busy}
                onClick={() => openStyleGuides(styleGuides.length > 0 ? "/settings/styles" : "/settings/styles/new")}
              >
                {styleGuides.length > 0 ? "Manage styles" : "Create a style"}
              </button>
            </>
          );
        })()}
      </div>
      <div className="mt-6 pt-4 border-t border-line">
        <div className="eyebrow mb-2">Trash</div>
        <p className="text-muted mb-3">Moving to Trash hides the project for 30 days. Restore it from the Projects page with everything in it; after 30 days it is deleted for good.</p>
        <button className="btn-danger" onClick={() => setConfirm(true)}>
          Move to Trash
        </button>
      </div>
      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title={`Move “${project.name}” to Trash?`}
        body="It stays in Trash for 30 days with all its mixes, history and footage, and can be restored from the Projects page. After that it's deleted for good."
        confirmLabel="Move to Trash"
        danger
        onConfirm={async () => {
          // The next tab can bring another computer to the window before this is done.
          const device = activeDevice, tab = tabKey(project.id, device);
          // The engine's news of it can come before the reply, and closes this editor. Leaving a project on another
          // computer can load the window again too, so Projects is told at whichever comes first.
          const replied = new AbortController();
          const news = new Promise<void>(resolve => window.addEventListener(PROJECT_TRASHED, event => {
            if ((event as CustomEvent<string>).detail === tab) resolve();
          }, { signal: replied.signal }));
          await Promise.race([deleteProject(project.id), news]).finally(() => replied.abort());
          if (device) removeCachedProject(device, project.id);
          // Back at the library, the note there offers Undo.
          announceProjectTrashed(project.id, project.name, device);
          setOpen(false);
          closeTrashedTab(tab);
        }}
      />
    </Drawer>
  );
}
