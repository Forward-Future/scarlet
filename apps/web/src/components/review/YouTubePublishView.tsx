import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useInRouterContext, useLocation, useNavigate } from "react-router-dom";
import {
  fullRenderContext,
  ScarletApiError,
  type YouTubeChaptersResponse,
  type YouTubeUploadJob,
  type YouTubeVisibility,
} from "@scarlet/shared";
import { appLog, errorName } from "../../lib/appLog";
import { activeDevice, api, errorMessage } from "../../lib/client";
import { trackSave } from "../../lib/pendingSaves";
import { draftText, useLocalText } from "../../lib/localChoice";
import { desktop } from "../../lib/desktop";
import { PICTURE_DONE } from "../../lib/exportJobs";
import { fmtBytes, pct, remainingTimeLabel } from "../../lib/format";
import { cachedComputer } from "../../lib/linkedDevices";
import type { ProjectData } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { useYouTubeStore } from "../../stores/youtube";
import { ReportLink } from "../shell/ReportLink";
import { SlowProgressReport } from "../shell/SlowProgressReport";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { ActivityProgress, CopyLabel, DotList, Icon, InlineError, Spinner } from "../ui/primitives";

export function isYouTubeUploadActive(phase?: YouTubeUploadJob["phase"]): boolean {
  return phase === "queued" || phase === "rendering" || phase === "uploading";
}

const VISIBILITY_OPTIONS: Array<{ value: YouTubeVisibility; label: string }> = [
  { value: "private", label: "Private (draft)" },
  { value: "unlisted", label: "Unlisted" },
  { value: "public", label: "Public" },
];

function RouterSettingsButton({ className, children, onBeforeNavigate }: { className?: string; children: ReactNode; onBeforeNavigate?: () => void }) {
  const navigate = useNavigate();
  const location = useLocation();
  return (
    <button
      type="button"
      className={className}
      onClick={() => {
        useUiStore.setState({ settingsReturnTo: `${location.pathname}${location.search}` });
        onBeforeNavigate?.();
        navigate("/settings#youtube");
      }}
    >
      {children}
    </button>
  );
}

function SettingsLinkButton({ className, children, onBeforeNavigate }: { className?: string; children: ReactNode; onBeforeNavigate?: () => void }) {
  const inRouter = useInRouterContext();
  if (!inRouter) {
    return <a href="/settings#youtube" className={className} onClick={onBeforeNavigate}>{children}</a>;
  }
  return <RouterSettingsButton className={className} onBeforeNavigate={onBeforeNavigate}>{children}</RouterSettingsButton>;
}

export function useYouTubePublish(current: ProjectData, active: boolean, hasCut: boolean, duration: number, onSubmit: () => void) {
  const { project } = current;
  const version = project.head;
  const context = fullRenderContext(project);
  // YouTube belongs to the desktop where the project lives. Its account and uploads never cross a link.
  const linkedHost = activeDevice ? cachedComputer(activeDevice) : undefined;
  const local = active && !linkedHost;
  const status = useYouTubeStore(s => linkedHost ? null : s.status);
  const loadStatus = useYouTubeStore(s => s.loadStatus);
  const [statusFailed, setStatusFailed] = useState(false);
  const checkChannel = useCallback(async () => {
    setStatusFailed(false);
    setStatusFailed(!(await loadStatus()));
  }, [loadStatus]);
  const applyStatus = useYouTubeStore(s => s.applyStatus);
  const upload = useYouTubeStore(s => linkedHost ? undefined : s.uploads[current.id]);
  const uploading = isYouTubeUploadActive(upload?.phase);
  const loadProjectUploads = useYouTubeStore(s => s.loadProjectUploads);
  const applyUpload = useYouTubeStore(s => s.applyUpload);
  const clearUpload = useYouTubeStore(s => s.clearUpload);

  const [chapterResult, setChapterResult] = useState<{
    projectId: string; version: string; response?: YouTubeChaptersResponse; error?: string;
  }>();
  // Only the editor's words are a draft. Rebuild automatic chapters and require fresh publication consent.
  const draftKey = `scarlet.youtubeDraft.v1/${current.id}/${project.branchId ?? project.branch ?? "main"}`;
  const [editedDescription, writeDescription] = useLocalText(draftKey + "/description");
  const [editedTitle, writeTitle] = useLocalText(draftKey + "/title");
  // The engine keeps returning the last finished job after a restart. It can only consume its own draft.
  const [submittedId, setSubmittedId] = useLocalText(draftKey + "/upload");
  const completedDraft = upload?.phase === "done" && upload.id === submittedId;
  const doneCurrent = upload?.phase === "done" && upload.context === context
    && (completedDraft || (editedTitle === null && editedDescription === null));
  const setTitle = (value: string) => { if (submittedId) setSubmittedId(null); writeTitle(value); };
  const setDescription = (value: string) => { if (submittedId) setSubmittedId(null); writeDescription(value); };
  const title = (editedTitle ?? project.name.trim()).slice(0, 100);
  const forVersion = chapterResult?.projectId === current.id && chapterResult.version === version ? chapterResult : undefined;
  const chapters = forVersion?.response?.chapters ?? [];
  const chaptersText = forVersion?.response?.chaptersText ?? "";
  const chaptersError = forVersion?.error ?? "";
  const manualDescription = editedDescription !== null;
  const description = editedDescription?.slice(0, 5000) ?? chaptersText;
  const loadChapters = local && !uploading && !doneCurrent && hasCut && duration > 0 && !!version && !forVersion?.response;
  const loadingChapters = loadChapters && !chaptersError;
  const [visibility, setVisibility] = useState<YouTubeVisibility>("private");
  const [connectBusy, setConnectBusy] = useState(false);
  const [submitBusy, setSubmitBusy] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [copiedChapters, setCopiedChapters] = useState(false);

  useEffect(() => {
    if (!loadChapters || !version) return;
    const controller = new AbortController();
    const projectId = current.id;
    void api.youtubeChapters(projectId, version, controller.signal).then(response => {
      if (!controller.signal.aborted) setChapterResult({ projectId, version, response });
    }, err => {
      if (!controller.signal.aborted) setChapterResult({ projectId, version, error: errorMessage(err) });
    });
    return () => controller.abort();
  }, [loadChapters, current.id, version]);

  useEffect(() => {
    if (!local) return;
    void checkChannel();
    void loadProjectUploads(current.id);
  }, [local, current.id, checkChannel, loadProjectUploads]);

  // Poll gently while OAuth sign-in is waiting or an upload is active (backs up WS events).
  useEffect(() => {
    if (!local) return;
    if (status?.state !== "connecting" && !uploading) return;
    const timer = window.setInterval(() => {
      if (status?.state === "connecting") void loadStatus();
      if (uploading && upload?.id) {
        // A job the engine no longer has, as after it restarted, is gone: reading its list again says the upload stopped.
        void api.youtubeUpload(upload.id).then(r => applyUpload(r.upload)).catch(err => {
          if (err instanceof ScarletApiError && err.status === 404) void loadProjectUploads(current.id);
        });
      }
    }, 1500);
    return () => window.clearInterval(timer);
  }, [local, status?.state, uploading, upload?.id, current.id, loadStatus, applyUpload, loadProjectUploads]);

  const connected = status?.state === "connected" && !status.needsReconnect;
  // A project has one upload at a time, whichever of its mixes it was for. Its failure stays with that mix, also after a later edit.
  const failed = upload?.phase === "failed" && (upload.context === context || upload.id === submittedId);
  const ready = local && hasCut && duration > 0 && !!version && connected && !uploading && !submitBusy
    && (!loadingChapters || manualDescription);

  useEffect(() => {
    if (completedDraft) {
      writeTitle(null);
      writeDescription(null);
      setSubmittedId(null);
    }
    if (doneCurrent) setVisibility("private");
  }, [doneCurrent, completedDraft, draftKey]);

  const connectYouTube = async () => {
    if (!local || uploading || submitBusy) return;
    setConnectBusy(true);
    setSubmitError("");
    try {
      const res = await api.youtubeConnect();
      applyStatus(res.status);
      if (res.authUrl) await desktop.openUrl(res.authUrl);
    } catch (err) {
      setSubmitError(errorMessage(err));
    } finally {
      setConnectBusy(false);
    }
  };

  const copyChapters = async () => {
    if (!chaptersText) return;
    try {
      await navigator.clipboard.writeText(chaptersText);
      setCopiedChapters(true);
      window.setTimeout(() => setCopiedChapters(false), 1800);
    } catch (error) {
      // Clipboard may be unavailable in restricted contexts.
      appLog("error", "clipboard", { what: "chapters", name: errorName(error) }, { level: "warn" });
    }
  };

  const publish = async () => {
    if (!ready) return;
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      setSubmitError("Enter a video title.");
      return;
    }
    onSubmit();
    setSubmitBusy(true);
    setSubmitError("");
    try {
      const { upload: job } = await trackSave(api.youtubePublish(current.id, {
        version,
        expectedChannelId: status.channel?.id,
        title: cleanTitle,
        description,
        visibility,
        quality: "delivery",
      }));
      // Export can be closed and reopened while the acceptance response is in flight.
      if (draftText(draftKey + "/title") === editedTitle && draftText(draftKey + "/description") === editedDescription) {
        setSubmittedId(job.id);
      }
      applyUpload(job);
    } catch (err) {
      setSubmitError(errorMessage(err));
    } finally {
      setSubmitBusy(false);
    }
  };

  const cancelUpload = async () => {
    if (!upload || !uploading) return;
    try {
      const { upload: next } = await api.youtubeCancelUpload(upload.id);
      applyUpload(next);
    } catch (err) {
      setSubmitError(errorMessage(err));
    }
  };

  const openStudio = async () => {
    if (!upload?.studioUrl) return;
    setSubmitError("");
    try {
      await desktop.openUrl(upload.studioUrl);
    } catch (err) {
      setSubmitError(errorMessage(err));
    }
  };

  const resetFinished = () => {
    clearUpload(current.id);
    setSubmitError("");
  };

  return {
    linkedHost,
    status,
    statusFailed,
    checkChannel,
    connected,
    chapters,
    chaptersText,
    loadingChapters,
    chaptersError,
    title,
    setTitle,
    description,
    setDescription,
    visibility,
    setVisibility,
    connectBusy,
    submitBusy,
    submitError,
    copiedChapters,
    upload,
    uploading,
    doneCurrent,
    failed,
    canPublish: ready && title.trim().length > 0,
    connectYouTube,
    copyChapters,
    publish,
    cancelUpload,
    openStudio,
    resetFinished,
  };
}

export type YouTubePublishController = ReturnType<typeof useYouTubePublish>;

export function YouTubePublishView({
  ctrl,
  hasCut,
  onClose,
}: {
  ctrl: YouTubePublishController;
  hasCut: boolean;
  onClose(): void;
}) {
  const {
    status, connected, chapters, loadingChapters, chaptersError, title, setTitle, description, setDescription,
    visibility, setVisibility, connectBusy, submitBusy, submitError, copiedChapters, upload, uploading, doneCurrent, failed,
  } = ctrl;

  if (ctrl.linkedHost) return (
    <div className="export-empty" role="status" data-testid="youtube-publish-view">
      <Icon name="computer-chip" size={16} />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        To publish to YouTube, open this project in Scarlet on <strong className="font-medium text-fg">{ctrl.linkedHost.name}</strong>.
      </span>
    </div>
  );

  const percent = Math.round((upload?.progress ?? 0) * 100);
  const counting = upload?.phase === "rendering" && percent > 0 && percent < PICTURE_DONE;
  const progressContent = () => {
    if (!upload) return null;
    if (upload.phase === "queued") return "Preparing upload…";
    if (upload.phase === "rendering") {
      if (counting) {
        const remaining = upload.remainingSeconds !== undefined ? remainingTimeLabel(upload.remainingSeconds) : "";
        return <DotList items={["Exporting…", pct(upload.progress), remaining || undefined]} />;
      }
      return "Exporting…";
    }
    if (upload.phase === "uploading") {
      const bytes = upload.bytesTotal
        ? `${fmtBytes(upload.bytesUploaded ?? 0)} / ${fmtBytes(upload.bytesTotal)}`
        : undefined;
      return <DotList items={["Uploading to YouTube…", pct(upload.progress), bytes]} />;
    }
    return null;
  };

  // A reopened sheet has fresh form defaults. Only the submitted job describes what is going live.
  if (uploading && upload) return (
    <div data-testid="youtube-publish-view">
      <div className="export-progress-card" data-testid="youtube-upload-progress">
        <div className="flex min-w-0 items-start gap-3">
          <span className="export-progress-file min-w-0 flex-1 [overflow-wrap:anywhere]" data-log-private>{upload.title}</span>
          <span className="chip shrink-0 bg-raised text-fg">
            {VISIBILITY_OPTIONS.find(option => option.value === upload.visibility)?.label}
          </span>
        </div>
        <div>
          <ActivityProgress label={`YouTube upload progress for ${upload.title}`}
            value={upload.phase === "queued" ? undefined : upload.progress}>
            {progressContent()}
          </ActivityProgress>
          {(counting || (upload.phase === "uploading" && upload.progress < 1)) && (
            <SlowProgressReport progress={`${upload.id}:${upload.phase}:${upload.progress}:${upload.bytesUploaded}`} />
          )}
          {upload.reusedRender && upload.phase === "uploading" && (
            <p className="mt-1 text-detail text-dim">Reused your last export.</p>
          )}
        </div>
        <p className="text-xs text-muted">Your upload continues in the background while you edit.</p>
        {submitError && <InlineError>{submitError}</InlineError>}
      </div>
    </div>
  );

  return (
    <div className="space-y-4" data-testid="youtube-publish-view">
      {/* Account status bar */}
      <div className="flex items-center justify-between gap-3 rounded-lg border border-line bg-bg/60 px-3 py-2 text-[12px]">
        {!status ? ctrl.statusFailed ? (
          <>
            <span role="alert">Couldn’t check YouTube.</span>
            <button type="button" className="btn-quiet" onClick={() => void ctrl.checkChannel()}>Retry</button>
          </>
        ) : (
          <span role="status" className="inline-flex items-center gap-2 text-muted">
            <Spinner className="size-3.5" />Checking YouTube…
          </span>
        ) : connected && status.channel ? (
          <>
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <span className="size-2 rounded-full bg-ok shrink-0" aria-hidden />
              <span className="text-fg font-medium truncate">{status.channel.title}</span>
              {status.channel.handle && <span className="text-dim truncate">{status.channel.handle}</span>}
            </div>
            {!submitBusy && <SettingsLinkButton className="btn-quiet text-detail py-0.5 px-2 shrink-0" onBeforeNavigate={onClose}>
              Switch account
            </SettingsLinkButton>}
          </>
        ) : status?.state === "connecting" ? (
          <div className="flex items-center gap-2 text-muted">
            <Spinner className="size-3.5" />
            <span>Waiting for Google sign-in in your browser…</span>
          </div>
        ) : (
          <>
            <div className="flex items-center gap-2 min-w-0 flex-1 text-muted">
              <span className={`size-2 rounded-full shrink-0 ${status?.needsReconnect ? "bg-warn" : "bg-dim"}`} aria-hidden />
              <span className="text-balance">
                {status?.needsReconnect
                  ? "Your YouTube sign-in expired. Reconnect to upload."
                  : "Connect your YouTube channel to upload straight from Scarlet."}
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {status?.configured ? (
                <button type="button" className="btn-ghost text-[12px] py-1 px-2.5" disabled={connectBusy} onClick={() => void ctrl.connectYouTube()}>
                  {status.needsReconnect ? "Reconnect" : "Connect YouTube"}
                </button>
              ) : (
                <SettingsLinkButton className="btn-ghost text-[12px] py-1 px-2.5" onBeforeNavigate={onClose}>
                  Connect in Settings
                </SettingsLinkButton>
              )}
            </div>
          </>
        )}
      </div>

      {!hasCut ? (
        <div className="export-empty" role="status">
          <Icon name="film" size={16} />
          <span>There’s no video to publish yet.</span>
        </div>
      ) : doneCurrent && upload ? (
        /* Completed upload confirmation card */
        <div className="rounded-xl border border-line bg-bg/70 p-4 space-y-2" role="status" data-testid="youtube-upload-done">
          <div className="flex items-start gap-2.5">
            <span className="mt-0.5 text-ok shrink-0"><Icon name="check" size={16} /></span>
            <div className="min-w-0 flex-1">
              <div className="text-[13.5px] font-medium text-fg">Uploaded to YouTube</div>
              <p className="mt-0.5 text-[12px] text-muted truncate">{upload.title}</p>
              <div className="mt-1.5 flex flex-wrap items-center gap-2 text-detail text-dim">
                <span className="chip bg-raised text-fg capitalize">{upload.visibility}</span>
                {upload.reusedRender && <span>Reused your last export.</span>}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <fieldset disabled={submitBusy} className="min-w-0 space-y-4">
          {/* Title */}
          <div>
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <label className="label mb-0 whitespace-nowrap" htmlFor="yt-title">Title</label>
              <span className="shrink-0 whitespace-nowrap text-detail text-dim tnum">{title.length} / 100</span>
            </div>
            <input
              id="yt-title"
              className="field"
              maxLength={100}
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder="Video title"
            />
          </div>

          {/* Description with the video's chapters */}
          <div>
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 mb-1.5">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 min-w-0">
                <label className="label mb-0 whitespace-nowrap" htmlFor="yt-description">Description</label>
                {loadingChapters ? (
                  <span role="status" className="inline-flex items-center gap-1 whitespace-nowrap text-detail text-dim">
                    <Spinner className="size-3" /> Loading chapters…
                  </span>
                ) : chapters.length > 0 ? (
                  <span className="whitespace-nowrap text-detail text-dim">
                    {chapters.length} {chapters.length === 1 ? "chapter" : "chapters"} from the video
                  </span>
                ) : null}
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-2">
                {chapters.length > 0 && (
                  <button
                    type="button"
                    className="btn-quiet text-detail py-0.5 px-1.5"
                    onClick={() => void ctrl.copyChapters()}
                  >
                    <CopyLabel copied={copiedChapters}>Copy chapters</CopyLabel>
                  </button>
                )}
                <span className="shrink-0 whitespace-nowrap text-detail text-dim tnum">{description.length} / 5,000</span>
              </div>
            </div>
            <textarea
              id="yt-description"
              rows={6}
              className="field block min-h-[124px] py-2 text-[13px] resize-y font-sans leading-relaxed"
              maxLength={5000}
              value={description}
              onChange={e => setDescription(e.target.value)}
              placeholder="Video description and 0:00 chapters…"
            />
            {chaptersError && <InlineError>{chaptersError}</InlineError>}
          </div>

          {/* Visibility */}
          <div>
            <label className="label" htmlFor="yt-visibility">Visibility</label>
            <PreferenceSelect
              id="yt-visibility"
              value={visibility}
              onChange={setVisibility}
              disabled={submitBusy}
              options={VISIBILITY_OPTIONS}
            />
            <p className="mt-1.5 text-description text-muted text-balance">
              {visibility === "private"
                ? "Uploads as a Private draft in YouTube Studio so you can finish details before going live."
                : visibility === "unlisted"
                  ? "Anyone with the link can watch. Hidden from search and your channel."
                  : "Visible to everyone on YouTube right away."}
            </p>
          </div>
        </fieldset>
      )}

      {/* Upload or submission errors */}
      {(submitError || (failed && upload?.error)) && (
        <div className="space-y-1.5">
          <InlineError>{submitError || upload?.error}</InlineError>
          <div className="flex flex-wrap items-center gap-2">
            {failed && upload?.errorCode === "youtube_reconnect_required" && (
              <SettingsLinkButton className="btn-ghost text-[12px]" onBeforeNavigate={onClose}>
                Reconnect in Settings
              </SettingsLinkButton>
            )}
            {failed && (
              <ReportLink
                className="btn-quiet -ml-2"
                label="Report this problem"
                about={`YouTube upload failed${upload?.errorCode ? ` (${upload.errorCode})` : ""}`}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function YouTubePublishFooter({
  ctrl,
  onClose,
}: {
  ctrl: YouTubePublishController;
  onClose(): void;
}) {
  const { uploading, doneCurrent, failed, canPublish, submitBusy, upload } = ctrl;

  if (ctrl.linkedHost) return <button type="button" className="btn-primary" onClick={onClose}>Close</button>;

  if (uploading) {
    return (
      <>
        <button type="button" className="btn-quiet" onClick={() => void ctrl.cancelUpload()}>
          Cancel upload
        </button>
        <button type="button" className="btn-primary" onClick={onClose}>
          Continue editing
        </button>
      </>
    );
  }

  if (doneCurrent && upload?.studioUrl) {
    return (
      <>
        <button type="button" className="btn-quiet mr-auto" onClick={ctrl.resetFinished}>
          Upload again
        </button>
        <button type="button" className="btn-ghost" onClick={onClose}>
          Close
        </button>
        <button type="button" className="btn-primary" onClick={() => void ctrl.openStudio()}>
          <Icon name="link" size={14} /> Open in YouTube Studio
        </button>
      </>
    );
  }

  return (
    <>
      <button type="button" className="btn-ghost" onClick={onClose}>
        Cancel
      </button>
      <button
        type="button"
        className="btn-primary"
        disabled={!canPublish}
        onClick={() => void ctrl.publish()}
      >
        {submitBusy && <Spinner className="size-3" />}
        {failed ? "Retry upload" : "Publish to YouTube"}
      </button>
    </>
  );
}
