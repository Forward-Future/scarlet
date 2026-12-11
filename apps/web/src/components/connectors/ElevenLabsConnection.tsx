import { useEffect, useState } from "react";
import elevenLabsWordmark from "../../assets/providers/elevenlabs-wordmark.svg";
import { errorMessage } from "../../lib/client";
import { computerApi } from "../../lib/computerApi";
import { Icon, InlineError, Spinner } from "../ui/primitives";
import type { ElevenLabsTranscriptionSetup } from "@scarlet/shared";

export function ElevenLabsConnection() {
  const [setup, setSetup] = useState<ElevenLabsTranscriptionSetup>();
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [action, setAction] = useState<"connect" | "disconnect">();
  const [error, setError] = useState("");
  const browser = setup?.connection === "browser";
  const busy = !!action;

  useEffect(() => {
    let active = true;
    void computerApi().settings().then(
      result => { if (active) setSetup(result.elevenLabsTranscription); },
      failure => { if (active) setError(errorMessage(failure)); },
    ).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [attempt]);

  async function update(next: "connect" | "disconnect") {
    setAction(next);
    setError("");
    try {
      const client = computerApi();
      setSetup(await (next === "connect" ? client.connectElevenLabs() : client.disconnectElevenLabs()));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setAction(undefined);
    }
  }

  const signInLabel = action === "connect" ? "Waiting for sign-in…" : browser ? "Switch workspace" : "Sign in with ElevenLabs";
  return <section id="elevenlabs" className="card space-y-3 p-5" aria-labelledby="elevenlabs-heading">
    <div className="flex flex-wrap items-center gap-3">
      <div className="transcription-heading min-w-0 flex-1 basis-48">
        <span className="transcription-glyph"><Icon name="audio" size={22} /></span>
        <div className="min-w-0">
          <h2 id="elevenlabs-heading">ElevenLabs</h2>
          <p className="break-words leading-5 text-muted">
            {browser ? `Transcription is billed to ${setup.workspaceName ?? "the workspace you authorized"}.`
              : setup?.connection === "environment" ? "Connected using local credentials."
              : "Connect a workspace to use ElevenLabs for speech transcription."}
          </p>
        </div>
      </div>
      {loading ? <Spinner className="size-4" /> : setup?.canSignIn && (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={browser ? "btn-quiet py-0.5" : "btn-primary px-2.5"}
            aria-label={signInLabel} disabled={busy} onClick={() => void update("connect")}>
            {browser || action === "connect" ? signInLabel : (
              <span className="inline-flex items-baseline gap-1">
                Sign in with<img src={elevenLabsWordmark} alt="" className="h-[10px] w-auto" />
              </span>
            )}
          </button>
          {browser && <button type="button" className="btn-quiet py-0.5 text-muted" disabled={busy}
            onClick={() => void update("disconnect")}>
            {action === "disconnect" ? "Disconnecting…" : "Disconnect"}
          </button>}
        </div>
      )}
      {!loading && !setup && error && <button type="button" className="btn-quiet" onClick={() => {
        setLoading(true);
        setError("");
        setAttempt(value => value + 1);
      }}>Retry</button>}
    </div>
    {action === "connect" && <p role="status" className="text-xs text-muted">Finish sign-in and choose your workspace in your browser.</p>}
    {!loading && !error && !setup && <p className="text-xs text-muted">ElevenLabs setup isn’t available on this computer.</p>}
    {setup && !setup.canSignIn && <p className="text-xs text-muted">Open Settings on the computer that holds your library to manage sign-in.</p>}
    <InlineError>{error}</InlineError>
  </section>;
}
