import { CHECK_IN_KINDS, type CheckIn } from "@scarlet/shared";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { Icon, InlineError } from "../ui/primitives";
import { useServerSetting } from "./useServerSetting";

const steps: { value: CheckIn; label: string }[] = [
  { value: "less", label: "Less" },
  { value: "balanced", label: "Balanced" },
  { value: "more", label: "More" },
];

/**
 * How much Scarlet checks with the editor: which kinds of cut and kept repeat a pass brings them, never a number,
 * share or quota. The same for every project, saved as chosen.
 */
export function CheckInSettings() {
  const { value, busy, error, choose } = useServerSetting("checkIn");
  if (!value) return error ? <InlineError>{error}</InlineError> : null;
  return (
    <section className="card transcription-preferences check-in-preferences" aria-labelledby="check-in-heading">
      <div className="transcription-header">
        <div className="transcription-heading">
          <span className="transcription-glyph"><Icon name="review" size={22} /></span>
          <div>
            <h2 id="check-in-heading">Checking with you</h2>
            <p>Which of a pass’s cuts Scarlet asks you to check.</p>
          </div>
        </div>
        <div className="min-w-0">
          <label className="label" htmlFor="check-in">Ask me to check</label>
          <PreferenceSelect id="check-in" value={value} disabled={busy} options={steps} onChange={next => void choose(next)} />
        </div>
      </div>
      {/* Two short sentences for every step: what Scarlet asks the editor to check, and where those cuts are meanwhile. */}
      <p className="transcription-status text-muted">Scarlet asks you about {CHECK_IN_KINDS[value]}. The cuts are already in the video and wait in Needs review until you keep them.</p>
      {error && <InlineError>{error}</InlineError>}
    </section>
  );
}
