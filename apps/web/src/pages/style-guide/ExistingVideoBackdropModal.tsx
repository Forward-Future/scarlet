import { useEffect, useMemo, useState } from "react";
import type { StyleGuidePreviewSourceClip, StyleGuidePreviewSourceProject, StyleGuideRecord } from "@scarlet/shared";
import { PreferenceSelect } from "../../components/ui/PreferenceSelect";
import { EmptyState, Icon, InlineError, Loading, Modal, Spinner } from "../../components/ui/primitives";
import { errorMessage } from "../../lib/client";
import { computerApi } from "../../lib/computerApi";
import { interactiveFrameUrl } from "../../components/review/thumbs";
import { formatPreviewTime } from "./PreviewBackdropMedia";

/**
 * Lets the editor pull a looping clip or still frame from any existing Scarlet project video
 * to use behind this style's design previews.
 */
export function ExistingVideoBackdropModal({
  open,
  guideId,
  currentMediaId,
  currentProjectId,
  currentTime,
  currentKind,
  onClose,
  onApplied,
  onUploadInstead,
}: {
  open: boolean;
  guideId: string;
  currentMediaId?: string;
  currentProjectId?: string;
  currentTime?: number;
  currentKind?: "video" | "image";
  onClose(): void;
  onApplied(updated: StyleGuideRecord): void;
  onUploadInstead(): void;
}) {
  const [projects, setProjects] = useState<StyleGuidePreviewSourceProject[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [projectId, setProjectId] = useState("");
  const [mediaId, setMediaId] = useState("");
  const [time, setTime] = useState(0);
  const [debouncedTime, setDebouncedTime] = useState(0);
  const [mode, setMode] = useState<"video" | "image">("video");
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let stale = false;
    setLoading(true);
    setLoadErr(null);
    setSaveErr(null);
    computerApi().styleGuidePreviewSources()
      .then(res => {
        if (stale) return;
        const list = res.projects ?? [];
        setProjects(list);
        if (!list.length) {
          setProjectId("");
          setMediaId("");
          setTime(0);
          setDebouncedTime(0);
          return;
        }
        const initialProject = (currentProjectId && list.find(p => p.projectId === currentProjectId)) || list[0]!;
        const initialClip = (currentMediaId && initialProject.clips.find(c => c.mediaId === currentMediaId)) || initialProject.clips[0]!;
        const initialTime = currentMediaId === initialClip.mediaId && currentTime !== undefined
          ? Math.min(currentTime, Math.max(0, (initialClip.duration ?? 0) - 0.1))
          : initialClip.suggestedTime;
        setProjectId(initialProject.projectId);
        setMediaId(initialClip.mediaId);
        setTime(initialTime);
        setDebouncedTime(initialTime);
        // A still frame taken from this video stays one, as its moment does.
        const keptStill = currentMediaId === initialClip.mediaId && currentKind === "image";
        setMode(initialClip.kind === "video" && !keptStill ? "video" : "image");
      })
      .catch(err => {
        if (!stale) setLoadErr(errorMessage(err));
      })
      .finally(() => {
        if (!stale) setLoading(false);
      });
    return () => { stale = true; };
  }, [open, currentProjectId, currentMediaId, currentTime, currentKind]);

  useEffect(() => {
    const id = window.setTimeout(() => setDebouncedTime(time), 110);
    return () => window.clearTimeout(id);
  }, [time]);

  const selectedProject = useMemo(
    () => projects.find(p => p.projectId === projectId) ?? projects[0],
    [projects, projectId],
  );
  const selectedClip: StyleGuidePreviewSourceClip | undefined = useMemo(
    () => selectedProject?.clips.find(c => c.mediaId === mediaId) ?? selectedProject?.clips[0],
    [selectedProject, mediaId],
  );

  const selectProject = (nextProjectId: string) => {
    setProjectId(nextProjectId);
    setSaveErr(null);
    const nextProject = projects.find(p => p.projectId === nextProjectId);
    const firstClip = nextProject?.clips[0];
    if (firstClip) {
      setMediaId(firstClip.mediaId);
      setTime(firstClip.suggestedTime);
      setDebouncedTime(firstClip.suggestedTime);
      setMode(firstClip.kind === "video" ? "video" : "image");
    }
  };

  const selectClip = (clip: StyleGuidePreviewSourceClip) => {
    setMediaId(clip.mediaId);
    setTime(clip.suggestedTime);
    setDebouncedTime(clip.suggestedTime);
    setMode(clip.kind === "video" ? "video" : "image");
    setSaveErr(null);
  };

  const isVideo = selectedClip?.kind === "video" && (selectedClip.duration ?? 0) > 0.25;
  const maxTime = isVideo ? Math.max(0, Math.round(((selectedClip!.duration ?? 0) - 0.1) * 10) / 10) : 0;
  const previewSrc = selectedClip
    ? interactiveFrameUrl(computerApi().frameUrl(selectedClip.mediaId, isVideo ? debouncedTime : 0, 960))
    : undefined;

  const apply = async () => {
    if (!selectedProject || !selectedClip || saving) return;
    setSaving(true);
    setSaveErr(null);
    try {
      const res = await computerApi().setStyleGuidePreviewBackdrop(guideId, {
        projectId: selectedProject.projectId,
        mediaId: selectedClip.mediaId,
        ...(isVideo ? { time, mode } : { mode: "image" }),
      });
      onApplied(res.styleGuide);
      onClose();
    } catch (err) {
      setSaveErr(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => { if (!saving) onClose(); }}
      title="Get from existing video"
      width={720}
    >
      {loading ? (
        <Loading label="Loading your videos…" />
      ) : loadErr ? (
        <div className="space-y-3">
          <InlineError>{loadErr}</InlineError>
          <div className="flex justify-end">
            <button type="button" className="btn-ghost" onClick={onClose}>Close</button>
          </div>
        </div>
      ) : projects.length === 0 ? (
        <EmptyState
          icon="film"
          title="No existing project videos yet"
          body="Add video or image footage to a Scarlet project, or upload your own photo or video directly."
          action={
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="btn-primary"
                onClick={() => {
                  onClose();
                  onUploadInstead();
                }}
              >
                <Icon name="upload" size={12} /> Upload photo or video
              </button>
              <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
            </div>
          }
        />
      ) : (
        <div className="sg-backdrop-picker">
          <div className="sg-backdrop-picker-row">
            <label htmlFor="sg-backdrop-project" className="sg-backdrop-picker-label">Project</label>
            <div className="min-w-0 flex-1">
              <PreferenceSelect
                id="sg-backdrop-project"
                label="Choose project"
                value={selectedProject?.projectId ?? ""}
                disabled={saving}
                options={projects.map(p => ({
                  value: p.projectId,
                  label: p.projectName,
                  tag: `${p.clips.length} ${p.clips.length === 1 ? "clip" : "clips"}`,
                }))}
                onChange={selectProject}
              />
            </div>
          </div>

          {selectedProject && selectedProject.clips.length > 1 && (
            <div className="sg-backdrop-clip-strip" role="listbox" aria-label="Videos in this project">
              {selectedProject.clips.map(clip => {
                const active = clip.mediaId === selectedClip?.mediaId;
                return (
                  <button
                    key={clip.mediaId}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`sg-backdrop-clip-card ${active ? "is-active" : ""}`}
                    disabled={saving}
                    onClick={() => selectClip(clip)}
                  >
                    <img
                      src={interactiveFrameUrl(computerApi().frameUrl(clip.mediaId, clip.suggestedTime, 240))}
                      alt=""
                      loading="lazy"
                    />
                    <span className="sg-backdrop-clip-name">{clip.name}</span>
                  </button>
                );
              })}
            </div>
          )}

          {selectedClip && (
            <>
              <div className="sg-backdrop-picker-frame">
                {previewSrc && <img src={previewSrc} alt={`Preview frame from ${selectedClip.name}`} />}
                <span className="sg-ab-tag">
                  {selectedClip.name}
                  {isVideo ? ` · ${formatPreviewTime(time)}` : ""}
                </span>
              </div>

              {isVideo && (
                <div className="sg-backdrop-picker-controls">
                  <div className="sg-backdrop-scrubber">
                    <label htmlFor="sg-backdrop-time" className="sg-backdrop-picker-label">Moment</label>
                    <input
                      id="sg-backdrop-time"
                      type="range"
                      min={0}
                      max={maxTime}
                      step={0.2}
                      value={Math.min(time, maxTime)}
                      disabled={saving}
                      aria-label="Choose moment in video"
                      onChange={e => setTime(Number(e.target.value))}
                    />
                    <span className="sg-backdrop-time tnum">
                      {formatPreviewTime(time)} / {formatPreviewTime(selectedClip.duration ?? 0)}
                    </span>
                  </div>

                  <div className="sg-backdrop-mode" role="group" aria-label="Preview format">
                    <button
                      type="button"
                      className={`sg-backdrop-mode-btn ${mode === "video" ? "is-active" : ""}`}
                      aria-pressed={mode === "video"}
                      disabled={saving}
                      onClick={() => setMode("video")}
                    >
                      Looping clip
                    </button>
                    <button
                      type="button"
                      className={`sg-backdrop-mode-btn ${mode === "image" ? "is-active" : ""}`}
                      aria-pressed={mode === "image"}
                      disabled={saving}
                      onClick={() => setMode("image")}
                    >
                      Still frame
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          <InlineError>{saveErr}</InlineError>

          <div className="sg-backdrop-picker-foot">
            <button type="button" className="btn-ghost" disabled={saving} onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={saving || !selectedClip}
              onClick={() => void apply()}
            >
              {saving ? <><Spinner className="size-3" /> Preparing…</> : "Use in preview"}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
