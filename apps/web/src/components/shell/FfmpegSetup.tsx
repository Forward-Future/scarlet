import { useEffect, useRef } from "react";
import { recordOnboarding } from "../../lib/onboarding";
import { create } from "zustand";
import { desktop, isDesktop, type FfmpegStatus } from "../../lib/desktop";
import { errorMessage, IS_MOCK } from "../../lib/client";
import { InlineError, Spinner } from "../ui/primitives";

/**
 * One install for the whole app: the Projects banner, the card in Settings and the sample project button share it,
 * so an install started on one page is still "Installing…" on the other, and can't be started twice.
 */
const useFfmpeg = create<{ status: FfmpegStatus | null; installing: boolean; error: string }>(() => ({ status: null, installing: false, error: "" }));

/** FFmpeg is missing on this desktop, as far as Scarlet has checked. False before the check and off the desktop. */
export function useFfmpegMissing(): boolean {
  const status = useFfmpeg(s => s.status);
  return isDesktop() && !IS_MOCK && !!status && !status.installed;
}

let statusRevision = 0;

function useFfmpegSetup(onboarding = false) {
  const active = isDesktop() && !IS_MOCK;
  const { status, installing, error } = useFfmpeg();

  useEffect(() => {
    if (!active || useFfmpeg.getState().installing) return;
    const check = ++statusRevision;
    void desktop.ffmpegStatus()
      .then(status => {
        if (check === statusRevision) useFfmpeg.setState({ status });
      })
      .catch(() => undefined);
  }, [active]);

  const install = async () => {
    if (useFfmpeg.getState().installing) return;
    // An earlier check must not replace the install result with a stale "missing".
    statusRevision++;
    useFfmpeg.setState({ installing: true, error: "" });
    if (onboarding) recordOnboarding("video_tools_install_started");
    try {
      const next = await desktop.ffmpegInstall();
      useFfmpeg.setState({ status: next });
      if (onboarding) recordOnboarding(next.installed ? "video_tools_installed" : "video_tools_install_failed");
    } catch (e) {
      if (onboarding) recordOnboarding("video_tools_install_failed");
      useFfmpeg.setState({ error: errorMessage(e) });
    } finally {
      useFfmpeg.setState({ installing: false });
    }
  };

  return { active, status, installing, error, install };
}

/**
 * Shown on the Projects screen only when FFmpeg is missing on desktop.
 * Disappears automatically once FFmpeg is installed.
 */
export function FfmpegSetupBanner({ onboarding = false }: { onboarding?: boolean }) {
  const { active, status, installing, error, install } = useFfmpegSetup(onboarding);
  const reportedMissing = useRef(false);
  useEffect(() => {
    if (onboarding && active && status && !status.installed && !reportedMissing.current) {
      reportedMissing.current = true;
      recordOnboarding("video_tools_missing");
    }
  }, [onboarding, active, status]);
  if (!active || !status || status.installed) return null;

  return (
    <section className="card ffmpeg-banner p-4 mb-5 flex flex-wrap items-center justify-between gap-4" role="region" aria-label="Video tools setup">
      <div className="min-w-0 space-y-1">
        <h2 className="text-[15px] leading-tight font-semibold tracking-[-.02em] text-fg">Install FFmpeg to import and export video</h2>
        <p className="text-[12.5px] text-muted">
          {status.canInstall
            ? "Scarlet downloads a verified copy of FFmpeg automatically — no terminal needed."
            : "Install FFmpeg from your system’s package manager (for example, sudo apt install ffmpeg), then reopen Scarlet."}
        </p>
        {error && <InlineError>{error}</InlineError>}
      </div>
      {status.canInstall && (
        <button type="button" className="btn-primary shrink-0" disabled={installing} onClick={() => void install()}>
          {installing ? <><Spinner className="size-3" /> Installing FFmpeg…</> : "Install FFmpeg"}
        </button>
      )}
    </section>
  );
}

/**
 * Shown in Settings > General on desktop so editors can check or install FFmpeg at any time.
 */
export function FfmpegSetupCard() {
  const { active, status, installing, error, install } = useFfmpegSetup();
  if (!active || !status) return null;

  return (
    <section className="card p-5 space-y-3" aria-labelledby="ffmpeg-setup-heading">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <h2 id="ffmpeg-setup-heading" className="text-[15px] leading-tight font-semibold tracking-[-.02em] text-fg">Video tools (FFmpeg)</h2>
          <p className="text-[12.5px] text-muted">
            {status.installed
              ? "Ready for importing, playback, and exports."
              : status.canInstall
                ? "Needed to import, play, and export video. Installs automatically without a terminal."
                : "Needed to import, play, and export video. Install the ffmpeg package from your system’s package manager."}
          </p>
        </div>
        {status.installed ? (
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
