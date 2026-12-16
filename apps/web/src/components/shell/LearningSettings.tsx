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
            <p>{value
              ? "Scarlet offers rules for your skills, from what you ask for and decide. Looking for one is a short model run, and nothing in a skill changes unless you approve it."
              : "Scarlet offers no new rules for your skills. Any already waiting stay in Learnings."}</p>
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
