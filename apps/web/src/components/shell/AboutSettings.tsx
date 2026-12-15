import { readSettings, saveSettings } from "../../lib/settingsSaves";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { FEATURE_NAMES, type TelemetryUnavailable } from "@scarlet/shared";
import appIcon from "../../../../desktop/src-tauri/icons/128x128@2x.png";
import { errorMessage } from "../../lib/client";
import { desktop } from "../../lib/desktop";
import { Icon, InlineError, Loading, Toggle } from "../ui/primitives";
import { ReportProblemCard } from "./ReportProblem";

export function AboutSettings() {
  return (
    <section className="about-settings" aria-label="About Scarlet">
      <div className="card about-build">
        <div className="about-identity">
          <img src={appIcon} width={72} height={72} alt="" />
          <div>
            <h2>Scarlet</h2>
            <dl>
              <div><dt>Version</dt><dd>{__SCARLET_VERSION__}</dd></div>
              {__SCARLET_REVISION__ && (
                <div><dt>Commit</dt><dd><code title={__SCARLET_REVISION__}>{__SCARLET_REVISION__.slice(0, 7)}</code></dd></div>
              )}
            </dl>
          </div>
        </div>
        <Link className="btn-ghost" to="/settings#updates">View updates <Icon name="chevron" size={12} /></Link>
      </div>
      <ReportProblemCard />
      <section className="card about-telemetry" aria-labelledby="telemetry-heading">
        <h2 id="telemetry-heading">Usage telemetry</h2>
        <TelemetrySwitch />
        <p>Scarlet releases send usage reports to PostHog in the US by default. We use them to see how often installations edit, whether editors return or export, and how they review Scarlet’s changes.</p>
        <details className="about-disclosure">
          <summary>What Scarlet sends<Icon name="chevron" size={12} /></summary>
          <div className="about-telemetry-details">
            <ul className="list-disc space-y-1 pl-5">
              <li>At startup, Scarlet sends the number of projects in your library, excluding the trash.</li>
              <li>When a tracked feature succeeds, Scarlet sends its name. This includes actions Scarlet takes on your behalf.</li>
              <li>When a task is queued, Scarlet sends its type, which of Claude Code, Codex or Gemini runs it, and its fast-mode setting. When it finishes, Scarlet sends the type, which of them ran it, outcome (done, failed or cancelled), interruption flag, duration when available, and number of recorded changes. For a failed task it also sends one category for why, such as not signed in, usage limit, timeout or crash, never the error message. This includes background transcriptions and resumed tasks.</li>
              <li>When an export finishes, Scarlet sends the render type, outcome and quality setting when available, and for a failed export one category for why. When any export succeeds (a video, a handoff folder, a timeline or captions), Scarlet sends which kind it was and whether it is this installation’s first.</li>
              <li>For YouTube uploads, Scarlet reports the outcome, the visibility you chose (public, unlisted or private), whether it reused a rendered video and, if the upload failed, a failure category. Video titles, descriptions, video IDs and channel details stay out of usage reports.</li>
              <li>When a file is added to a project, Scarlet sends whether it is video, audio, a picture or a graphic, whether you or Scarlet added it, and for video and audio how long it runs as a range: under a minute, 1–10, 10–30 or 30–60 minutes, or longer.</li>
              <li>When you explicitly keep an applied edit, send a revision about it or reject it, Scarlet sends the choice and an installation-specific code for that edit. The code links later choices about the same edit. A revision or a rejection counts when the request is accepted. Opening the card, dismissing it or leaving an edit untouched sends no review decision.</li>
            </ul>
            <p>Every event carries its time, a random event ID to prevent double counting, Scarlet version, whether it is a public release or a development build, operating system, processor architecture and an anonymous ID that links events from the same installation. PostHog sees the connection’s IP address. Scarlet disables location lookups and person profiles.</p>
            <p>Reports exclude account details, footage, audio, transcripts, prompts, notes, edit titles, revision text, project names, file paths, model names, error messages and the IDs Scarlet uses in your library.</p>
            <p>Cloud transcription is separate from usage reports. If you choose OpenAI or ElevenLabs, Scarlet sends audio to that service even when usage reports are off. With ElevenLabs live dictation, microphone audio goes to ElevenLabs as you speak.</p>
            <p>You can also turn reporting off by setting <code>SCARLET_TELEMETRY_ENABLED=false</code> before starting Scarlet.</p>
            <details>
              <summary className="fold"><Icon name="chevron" size={12} />All tracked feature names</summary>
              <ul className="mt-2 list-disc pl-5">{FEATURE_NAMES.map(name => <li key={name}><code>{name}</code></li>)}</ul>
            </details>
          </div>
        </details>
      </section>
      <ModelCredit />
    </section>
  );
}

function TelemetrySwitch() {
  const [state, setState] = useState<{ enabled: boolean; unavailable?: TelemetryUnavailable }>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const load = () => {
    setError("");
    return readSettings().then(({ settings, telemetryUnavailable }) => {
      setState({ enabled: settings.telemetryEnabled, unavailable: telemetryUnavailable });
    }).catch(e => setError(errorMessage(e)));
  };
  useEffect(() => { void load(); }, []);
  async function change(enabled: boolean) {
    setSaving(true);
    setError("");
    try {
      const { settings } = await saveSettings({ telemetryEnabled: enabled });
      setState({ enabled: settings.telemetryEnabled });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }
  return <>
    {state ? <div className="about-telemetry-toggle">
      <span className="whitespace-nowrap">Send usage reports</span>
      <Toggle label="Send usage reports" checked={!state.unavailable && state.enabled} disabled={saving || !!state.unavailable} onChange={change} />
    </div> : !error && <Loading label="Loading telemetry setting…" />}
    {state?.unavailable === "environment" && <p>Usage reports are turned off on this computer.</p>}
    {state?.unavailable === "unconfigured" && <p>Usage reports are turned off for this build.</p>}
    <InlineError>{error}</InlineError>
    {error && !state && <button className="btn-quiet" onClick={() => void load()}>Retry</button>}
  </>;
}

function ModelCredit() {
  const [error, setError] = useState("");
  const url = "https://desertant.com";
  return <details className="about-credits">
    <summary><Icon name="chevron" size={11} />Credits</summary>
    <p>
      Filler-word detection uses <a className="underline" href={url} onClick={e => {
        e.preventDefault();
        setError("");
        void desktop.openUrl(url).catch(e => setError(errorMessage(e)));
      }}>Uhm by Desert Ant Labs</a>.
    </p>
    <InlineError>{error}</InlineError>
  </details>;
}
