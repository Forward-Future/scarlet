import { CHECK_IN_SHARE, type CheckIn } from "@scarlet/shared";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { Icon, InlineError } from "../ui/primitives";
import { useServerSetting } from "./useServerSetting";

const steps: { value: CheckIn; label: string }[] = [
  { value: "less", label: "Less" },
  { value: "balanced", label: "Balanced" },
  { value: "more", label: "More" },
];

/**
 * How much Scarlet checks with the editor. At the end of a pass Scarlet orders its cuts by how likely each is to be
 * wrong, and the repeats it would keep by how likely each is a restart; this picks how far down each order the editor
 * is asked to look. The same for every project, saved as chosen.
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
            <p>How many of a pass’s cuts Scarlet asks you to check.</p>
          </div>
        </div>
        <div className="min-w-0">
          <label className="label" htmlFor="check-in">Ask me to check</label>
          <PreferenceSelect id="check-in" value={value} disabled={busy} options={steps} onChange={next => void choose(next)} />
        </div>
      </div>
      {/* Two short sentences for every step: what Scarlet asks the editor to check, and where those cuts are meanwhile. */}
      <p className="transcription-status text-muted">Scarlet asks you to check {CHECK_IN_SHARE[value]} of the cuts that take words out, and of the repeated lines it left in: the ones it is least sure of. The cuts are already in the video and wait in Needs review until you keep them.</p>
      {error && <InlineError>{error}</InlineError>}
    </section>
  );
}
