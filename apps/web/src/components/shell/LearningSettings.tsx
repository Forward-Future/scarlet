import { Icon, InlineError, Toggle } from "../ui/primitives";
import { useServerSetting } from "./useServerSetting";

/**
 * Whether Scarlet reads what the editor asks, and what they decide once a request's edits are done, for a rule to offer
 * for their skills (Learnings). Each read is a short model run of its own, so they can turn it off. With it off, no
 * finished shot is offered to keep either. The same for every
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
            <p>{value
              ? "Scarlet uses a short model run to suggest skill rules based on your decisions. You approve each change."
              : "Scarlet offers no new rules for your skills and doesn't ask to keep shots. Any already waiting stay."}</p>
          </div>
        </div>
        <div className="flex min-w-0 items-center justify-end">
          <Toggle checked={value} disabled={busy} label="Learnings" onChange={next => void choose(next)} />
        </div>
      </div>
      {error && <InlineError>{error}</InlineError>}
    </section>
  );
}
