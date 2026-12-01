import { Icon, InlineError, Toggle } from "../ui/primitives";
import { useServerSetting } from "./useServerSetting";

/**
 * Whether Scarlet reads what the editor asks, and what they decide once a request's edits are done, for a rule to offer
 * for their skills (Learnings). Each read is a short model run of its own, so they can turn it off. The same for every
 * project, saved as chosen.
 */
export function LearningSettings() {
  const { value, busy, error, choose } = useServerSetting("learningChecks");
  if (value === null) return error ? <InlineError>{error}</InlineError> : null;
  return (
    <section className="card transcription-preferences learning-preferences" aria-labelledby="learnings-heading">
      <div className="transcription-header">
        <div className="transcription-heading">
          <span className="transcription-glyph"><Icon name="bulb" size={22} /></span>
          <div>
            <h2 id="learnings-heading">Learnings</h2>
            <p>Rules Scarlet offers for your skills, from what you ask and decide.</p>
          </div>
        </div>
        <div className="flex min-w-0 items-center justify-end gap-3">
          <span className="text-[13px] text-muted">Offer rules</span>
          <Toggle checked={value} disabled={busy} label="Offer rules" onChange={next => void choose(next)} />
        </div>
      </div>
      <p className="transcription-status text-muted">{value
        ? "Scarlet reads each request, and your decisions once a request’s edits are done, for a rule to keep from now on. Each read is a short model run. Nothing in a skill changes unless you approve it."
        : "Scarlet doesn’t read your requests or decisions for rules, and offers none. Rules already waiting stay in Learnings."}</p>
      {error && <InlineError>{error}</InlineError>}
    </section>
  );
}
