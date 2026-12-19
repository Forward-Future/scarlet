import { trackSave } from "../../lib/pendingSaves";
import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { errorMessage } from "../../lib/client";
import { computerApi } from "../../lib/computerApi";
import { desktop } from "../../lib/desktop";
import { initials } from "../../lib/format";
import { isComposing } from "../../lib/hotkeys";
import { useYouTubeStore } from "../../stores/youtube";
import { ConfirmDialog, InlineError, Spinner } from "../ui/primitives";

function YouTubeMark({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <rect x="2" y="5" width="20" height="14" rx="4" stroke="currentColor" strokeWidth="1.6" />
      <path d="M10 9.25 15.25 12 10 14.75V9.25Z" fill="currentColor" />
    </svg>
  );
}

/**
 * Settings → Connectors → YouTube. Connecting is one press: Connect YouTube opens Google's sign-in in the browser, with
 * the Google app built into the build (the engine's `youtubeClient.ts`). The sign-in is kept on this computer only.
 * A build with no app of its own asks for the editor's own Google app there instead, and a build that has one keeps
 * that form behind a quiet link.
 */
export function YouTubeSettings() {
  const { hash } = useLocation();
  const cardRef = useRef<HTMLElement>(null);
  const status = useYouTubeStore(s => s.status);
  const loadStatus = useYouTubeStore(s => s.loadStatus);
  const applyStatus = useYouTubeStore(s => s.applyStatus);

  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [configOpen, setConfigOpen] = useState(false);
  const [clientIdDraft, setClientIdDraft] = useState("");
  const [clientSecretDraft, setClientSecretDraft] = useState("");
  const [configSavedNote, setConfigSavedNote] = useState("");
  // Disconnect and Remove saved client forget something saved, so each asks first.
  const [asking, setAsking] = useState<"disconnect" | "remove-client">();

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    if (hash === "#youtube") {
      cardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [hash]);

  // Poll gently while waiting for the browser OAuth callback in case live socket is delayed.
  useEffect(() => {
    if (status?.state !== "connecting") return;
    const timer = window.setInterval(() => { void loadStatus(); }, 1500);
    return () => window.clearInterval(timer);
  }, [status?.state, loadStatus]);

  const connected = status?.state === "connected" && !status.needsReconnect;
  const connecting = status?.state === "connecting";
  const needsReconnect = !!status?.needsReconnect;
  const configured = !!status?.configured;
  /** The editor's own Google app is the one in use, in place of the one built into Scarlet. */
  const ownApp = status?.configSource === "custom";

  const connect = async () => {
    setBusy(true);
    setActionError("");
    setConfigSavedNote("");
    try {
      const res = await computerApi().youtubeConnect();
      applyStatus(res.status);
      if (res.authUrl) {
        await desktop.openUrl(res.authUrl);
      }
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const cancelConnect = async () => {
    setBusy(true);
    setActionError("");
    try {
      const res = await computerApi().youtubeCancelConnect();
      applyStatus(res.status);
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    setActionError("");
    try {
      const res = await trackSave(computerApi().youtubeDisconnect());
      applyStatus(res.status);
      if (res.revocationUnconfirmed) {
        setActionError("Signed out on this computer. Google didn’t confirm that access was revoked. Check Scarlet’s access in your Google Account under Third-party connections.");
      }
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const needsSecret = !status?.hasCustomClientSecret;
  const canSaveConfig = Boolean(clientIdDraft.trim() && (!needsSecret || clientSecretDraft.trim()));

  const saveOAuthConfig = async () => {
    const id = clientIdDraft.trim();
    const secret = clientSecretDraft.trim();
    if (!id) {
      setActionError("Paste your Google app’s Client ID.");
      return;
    }
    if (!secret && needsSecret) {
      setActionError("Paste your Google app’s Client secret. Google requires both for Desktop apps.");
      return;
    }
    setBusy(true);
    setActionError("");
    setConfigSavedNote("");
    try {
      const res = await trackSave(computerApi().youtubeUpdateConfig({
        clientId: id,
        ...(secret ? { clientSecret: secret } : {}),
      }));
      applyStatus(res.status);
      setClientIdDraft("");
      setClientSecretDraft("");
      setConfigOpen(false);
      setConfigSavedNote("Saved on this computer. Press Connect YouTube to sign in.");
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const clearOAuthConfig = async () => {
    setBusy(true);
    setActionError("");
    setConfigSavedNote("");
    try {
      const res = await trackSave(computerApi().youtubeUpdateConfig({ clientId: null, clientSecret: null }));
      applyStatus(res.status);
      setClientIdDraft("");
      setClientSecretDraft("");
      setConfigOpen(false);
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const dotClass = connected ? "bg-ok" : needsReconnect ? "bg-warn" : connecting ? "bg-fg pulse" : "bg-dim";
  const channel = status?.channel;
  const shownError = actionError || (status?.state === "error" && status.error ? status.error : "");

  return (
    <section
      ref={cardRef}
      id="youtube-settings"
      data-testid="youtube-settings"
      className="card transcription-preferences youtube-settings"
      aria-labelledby="youtube-heading"
    >
      <div className="flex items-center gap-3 flex-wrap px-5 pt-5 pb-4">
        <div className="transcription-heading min-w-0 flex-1 basis-48">
          <span className="transcription-glyph"><YouTubeMark size={20} /></span>
          <div>
            <h2 id="youtube-heading">YouTube</h2>
            <p>Upload finished videos with chapters to YouTube Studio.</p>
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {connecting ? (
            <>
              {status?.authUrl && (
                <button
                  type="button"
                  className="btn-quiet text-[12px]"
                  onClick={() => void desktop.openUrl(status.authUrl!).catch(err => setActionError(errorMessage(err)))}
                >
                  Open browser again
                </button>
              )}
              <button type="button" className="btn-ghost" disabled={busy} onClick={() => void cancelConnect()}>
                Cancel
              </button>
            </>
          ) : connected ? (
            <button type="button" className="btn-ghost" disabled={busy} onClick={() => setAsking("disconnect")}>
              Disconnect
            </button>
          ) : needsReconnect ? (
            <>
              <button type="button" className="btn-quiet text-[12px]" disabled={busy} onClick={() => setAsking("disconnect")}>
                Disconnect
              </button>
              <button type="button" className="btn-primary" disabled={busy || !configured} onClick={() => void connect()}>
                Reconnect
              </button>
            </>
          ) : (
            // The one button: it opens Google's sign-in. A build with no Google app of its own asks for the editor's first.
            <button
              type="button"
              className="btn-primary"
              disabled={busy}
              aria-expanded={configured ? undefined : configOpen}
              onClick={() => {
                if (configured) return void connect();
                setConfigOpen(true);
                setActionError("");
              }}
            >
              Connect YouTube
            </button>
          )}
        </div>
      </div>

      {/* Status bar */}
      <div className={`transcription-status flex flex-wrap items-center justify-between gap-2 text-muted${needsReconnect ? " is-alert" : ""}`}>
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0">
          {connecting ? (
            <>
              <Spinner className="size-3.5 shrink-0" />
              <span>Waiting for Google sign-in in your browser…</span>
            </>
          ) : connected && channel ? (
            <>
              <span className="inline-flex items-center gap-2.5 min-w-0 max-w-full">
                {channel.thumbnailUrl ? (
                  <img
                    src={channel.thumbnailUrl}
                    alt=""
                    className="size-6 rounded-full object-cover border border-line shrink-0"
                  />
                ) : (
                  <span className="size-6 rounded-full bg-raised border border-line text-[10px] font-medium text-fg grid place-items-center shrink-0">
                    {initials(channel.title)}
                  </span>
                )}
                <span className={`size-2 rounded-full shrink-0 ${dotClass}`} aria-hidden />
                <span className="text-fg font-medium truncate">{channel.title}</span>
                {channel.handle && <span className="text-dim truncate">{channel.handle}</span>}
              </span>
              <span className="text-dim shrink-0 whitespace-nowrap">· Your sign-in stays on this computer</span>
            </>
          ) : needsReconnect ? (
            <>
              <span className={`size-2 rounded-full shrink-0 ${dotClass}`} aria-hidden />
              <span className="text-warn">Sign-in expired{channel ? ` for ${channel.title}` : ""}. Reconnect to upload.</span>
            </>
          ) : (
            <>
              <span className={`size-2 rounded-full shrink-0 ${dotClass}`} aria-hidden />
              <span>Not connected</span>
            </>
          )}
        </div>

        {/* The editor's own Google app is out of the way while Scarlet's signs in: a quiet link, never shown open. */}
        {!connecting && configured && (ownApp || !connected) && (
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              className="btn-quiet text-[12px] py-1 px-2 -mr-2"
              aria-expanded={configOpen}
              onClick={() => { setConfigOpen(o => !o); setActionError(""); }}
            >
              {ownApp ? "Your own Google app" : "Use your own Google app"}
            </button>
          </div>
        )}
      </div>

      {/* The editor's own Google app: all there is while the build has none of its own, and an option when it has. */}
      {configOpen && (
        <div
          className="mx-5 mb-5 rounded-lg border border-line bg-bg/60 p-3.5 space-y-3"
          role="group"
          aria-label="Your own Google app"
          onKeyDown={e => {
            // Enter in either field saves. On a button it presses that button.
            if (e.key === "Enter" && e.target instanceof HTMLInputElement && !isComposing(e) && !busy && canSaveConfig) {
              e.preventDefault();
              void saveOAuthConfig();
            }
          }}
        >
          <p className="text-[12px] text-muted leading-relaxed">
            {configured
              ? "Sign in with your own Google app instead: paste its Client ID and Client secret below."
              : "This build can’t sign in to YouTube by itself yet. Use your own Google app: paste its Client ID and Client secret below."}
            {" "}In Google Cloud Console, make a <strong className="text-fg font-medium">Desktop app</strong> client with the YouTube Data API turned on. It is saved on this computer only.
          </p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <div className="label">Client ID</div>
              <input
                aria-label="Client ID"
                className="field font-mono text-[12px]"
                value={clientIdDraft}
                onChange={e => setClientIdDraft(e.target.value)}
                placeholder={(ownApp && status?.clientIdHint) || "123456789-abc.apps.googleusercontent.com"}
                autoComplete="off"
                spellCheck={false}
              />
            </div>
            <div>
              <div className="label">Client secret</div>
              <input
                aria-label="Client secret"
                type="password"
                className="field font-mono text-[12px]"
                value={clientSecretDraft}
                onChange={e => setClientSecretDraft(e.target.value)}
                placeholder={status?.hasCustomClientSecret ? "Saved (leave blank to keep)" : "Paste client secret"}
                autoComplete="off"
                spellCheck={false}
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {status?.hasCustomClientId && (
              <button type="button" className="btn-quiet text-[12px] mr-auto" disabled={busy} onClick={() => setAsking("remove-client")}>
                Remove saved client
              </button>
            )}
            <button type="button" className="btn-ghost text-[12px]" disabled={busy} onClick={() => setConfigOpen(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn-primary text-[12px]"
              disabled={busy || !canSaveConfig}
              onClick={() => void saveOAuthConfig()}
            >
              {busy && <Spinner className="size-3" />} Save
            </button>
          </div>
        </div>
      )}

      {configSavedNote && <p className="mt-2 text-[12px] text-ok" role="status">{configSavedNote}</p>}
      <InlineError>{shownError}</InlineError>
      <ConfirmDialog open={asking === "disconnect"} onClose={() => setAsking(undefined)} onConfirm={disconnect}
        title="Disconnect YouTube?" confirmLabel="Disconnect" danger
        body={`Scarlet signs out of ${channel?.title ?? "your channel"} on this computer. Videos already on YouTube stay there, and you can connect again at any time.`} />
      <ConfirmDialog open={asking === "remove-client"} onClose={() => setAsking(undefined)} onConfirm={clearOAuthConfig}
        title="Remove your Google app?" confirmLabel="Remove" danger
        body="Scarlet forgets the Client ID and secret saved on this computer. You can paste them again later." />
    </section>
  );
}
