import { useEffect, useRef } from "react";
import { recordOnboarding } from "../../lib/onboarding";
import { isDesktop } from "../../lib/desktop";
import { IS_MOCK } from "../../lib/client";
import { useBeforeUnloadGuard } from "../../lib/uiHooks";
import { checkVideoTools, finishVideoSetup, installVideoTools, useVideoTools } from "../../lib/videoTools";
import { InlineError, Modal, Spinner } from "../ui/primitives";

const updateFfmpeg = "Install FFmpeg 5.1 or later with H.264 and AAC support for preview and export. Ubuntu 24.04 includes a compatible ffmpeg package; on Fedora, install full ffmpeg from RPM Fusion (not ffmpeg-free).";

/** No warning before the desktop check or when both tools are ready. */
export function useFfmpegIssue(): string | undefined {
  const { status, error } = useVideoTools();
  if (!isDesktop() || IS_MOCK || !status || status.installed || (status.canInstall && !error)) return undefined;
  return status.incompatible ? "FFmpeg needs an update" : "FFmpeg isn’t installed";
}

function useFfmpegSetup(onboarding = false) {
  const active = isDesktop() && !IS_MOCK;
  const { status, installing, error } = useVideoTools();
  useEffect(() => { if (active) void checkVideoTools(onboarding); }, [active, onboarding]);
  return { active, status, installing, error, install: () => installVideoTools(onboarding) };
}

const LACKS = { text: "draw text", photos: "read iPhone photos whole" };

/** Keep the original picker or project form in place until the requested import can proceed. */
export function VideoToolsForImport() {
  const { waiting, status, checking, error } = useVideoTools();
  useBeforeUnloadGuard(!!waiting);
  // This stays mounted even when Scarlet opens directly into a project.
  useEffect(() => {
    if (isDesktop() && !IS_MOCK) void checkVideoTools();
  }, []);
  if (!waiting || (status?.canInstall && !error)) return null;
  const cancel = () => finishVideoSetup(false);
  const manual = status && !status.canInstall;
  const check = manual || !status;
  return <Modal open title="Set up video tools" onClose={cancel} footer={<>
    <button type="button" className="btn-ghost" onClick={cancel}>Cancel</button>
    <button type="button" className="btn-primary" disabled={checking}
      onClick={() => void (check ? checkVideoTools(waiting.onboarding) : installVideoTools(waiting.onboarding))}>
      {checking ? <><Spinner className="size-3" />Checking…</>
        : check ? "Check again" : "Install and continue"}
    </button>
  </>}>
    <p className="text-[13px] text-muted">{status?.incompatible
      ? `${updateFfmpeg} Then choose Check again.`
      : <>Scarlet needs FFmpeg to open and export video. {manual
        ? "Install FFmpeg with your system’s package manager, then choose Check again."
        : !status ? "Scarlet couldn’t check whether it’s installed. Please try again."
        : "Installation failed. Try again to continue with your selection."}</>}</p>
    <InlineError>{error}</InlineError>
  </Modal>;
}

/**
 * Shown on the Projects screen only when FFmpeg is missing on desktop.
 * Disappears automatically once FFmpeg is installed.
 */
export function FfmpegSetupBanner({ onboarding = false }: { onboarding?: boolean }) {
  const { active, status, error, install } = useFfmpegSetup(onboarding);
  const reportedMissing = useRef(false);
  useEffect(() => {
    if (onboarding && active && status && !status.installed && !reportedMissing.current) {
      reportedMissing.current = true;
      recordOnboarding("video_tools_missing");
    }
  }, [onboarding, active, status]);
  if (!active || status?.installed || (!error && (!status || status.canInstall))) return null;
  if (!status) return <section className="card ffmpeg-banner p-4 mb-5">
    <InlineError>{error}</InlineError>
    <button type="button" className="btn-primary" onClick={() => void checkVideoTools(onboarding)}>Check again</button>
  </section>;

  return (
    <section className="card ffmpeg-banner p-4 mb-5 flex flex-wrap items-center justify-between gap-4" role="region" aria-label="Video tools setup">
      <div className="min-w-0 space-y-1">
        <h2 className="text-[15px] leading-tight font-semibold tracking-[-.02em] text-fg">
          {status.incompatible ? "FFmpeg needs an update" : "Scarlet couldn’t install FFmpeg"}
        </h2>
        <p className="text-[12.5px] text-muted">
          {status.incompatible ? `${updateFfmpeg} Then reopen Scarlet.` : status.canInstall
            ? "Scarlet needs FFmpeg to import and export video."
            : "Install FFmpeg from your system’s package manager (for example, sudo apt install ffmpeg on Ubuntu or sudo dnf install ffmpeg --allowerasing with RPM Fusion on Fedora), then reopen Scarlet."}
        </p>
        {error && <InlineError>{error}</InlineError>}
      </div>
      {status.canInstall && (
        <button type="button" className="btn-primary shrink-0" onClick={() => void install()}>
          Try again
        </button>
      )}
    </section>
  );
}

/**
 * Shown in Settings > Media on desktop so editors can check or install FFmpeg at any time.
 */
export function FfmpegSetupCard() {
  const { active, status, installing, error, install } = useFfmpegSetup();
  if (!active || !status || (!status.installed && status.canInstall && !error)) return null;
  const lacks = status.lacks ?? [];

  return (
    <section className="card p-5 space-y-3" aria-labelledby="ffmpeg-setup-heading">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <h2 id="ffmpeg-setup-heading" className="text-[15px] leading-tight font-semibold tracking-[-.02em] text-fg">Video tools (FFmpeg)</h2>
          <p className="text-[12.5px] text-muted">
            {status.installed
              ? lacks.length
                ? `Yours works, but it can’t ${lacks.map(lack => LACKS[lack]).join(" or ")}. Install Scarlet’s copy beside it, then restart Scarlet.`
                : "Ready for importing, playback, and exports."
              : status.incompatible ? `${updateFfmpeg} Then reopen Scarlet.` : status.canInstall
                ? "Setup failed. Try again to enable imports, playback, and exports."
                : "Needed to import, play, and export video. Install the ffmpeg package from your system’s package manager."}
          </p>
        </div>
        {status.installed && !lacks.length ? (
          <span className="text-[12.5px] text-muted shrink-0">✓ Installed</span>
        ) : status.canInstall ? (
          <button type="button" className="btn-primary shrink-0" disabled={installing} onClick={() => void install()}>
            {installing ? <><Spinner className="size-3" /> Installing FFmpeg…</> : "Install FFmpeg"}
          </button>
        ) : null}
      </div>
      {error && <InlineError>{error}</InlineError>}
    </section>
  );
}
