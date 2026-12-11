import { trackSave } from "../../lib/pendingSaves";
import { useEffect, useState } from "react";
import { errorMessage, IS_MOCK } from "../../lib/client";
import { desktop, isDesktop, type RequestsAtOnce } from "../../lib/desktop";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { InlineError, SectionTitle } from "../ui/primitives";
import { requestsAtOnceChoices } from "./requestsAtOnceChoices";

/**
 * Settings → Advanced → Requests at once: how many requests each assistant (Claude Code, Codex, Gemini) works on at
 * the same time. Saved in desktop.json (`maxParallel`) and applied to the running host straight away: lowering it
 * stops nothing, the host just starts no more until fewer are running. Desktop only.
 */
export function RequestsAtOnceSettings() {
  const [setting, setSetting] = useState<RequestsAtOnce | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const available = isDesktop() && !IS_MOCK;

  useEffect(() => {
    if (!available) return;
    void desktop.requestsAtOnce().then(setSetting).catch(e => setError(errorMessage(e)));
  }, [available]);

  if (!available) return null;

  async function choose(value: number) {
    if (!setting) return;
    const previous = setting;
    setSetting({ ...setting, value });
    setSaving(true);
    setError("");
    try {
      setSetting(await trackSave(desktop.saveRequestsAtOnce(value)));
    } catch (e) {
      setSetting(previous);
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="card p-5" aria-label="Requests at once" id="parallel">
      <SectionTitle>Requests at once</SectionTitle>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
        <div className="min-w-0">
          <label className="block text-[13px] font-medium text-fg" htmlFor="requests-at-once">Per assistant</label>
          <p className="mt-0.5 text-[12px] text-muted">
            How many requests Claude Code, Codex or Gemini works on at the same time, across your projects. Requests about
            the same part of a video still take turns. <strong className="font-bold">More at once uses your plan’s limits faster.</strong>
          </p>
        </div>
        <div className="sm:w-48 shrink-0">
          {setting ? (
            <PreferenceSelect id="requests-at-once" value={setting.value} disabled={saving}
              options={requestsAtOnceChoices(setting)} onChange={value => void choose(value)} />
          ) : null}
        </div>
      </div>
      <InlineError>{error}</InlineError>
    </section>
  );
}
