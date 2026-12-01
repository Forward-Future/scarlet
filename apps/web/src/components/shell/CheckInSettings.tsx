import { CHECK_IN_KINDS, CHECK_IN_SHARE, type CheckIn } from "@scarlet/shared";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { Icon, InlineError, Toggle } from "../ui/primitives";
import { useServerSetting } from "./useServerSetting";

const steps: { value: CheckIn; label: string }[] = [
  { value: "less", label: "Less" },
  { value: "balanced", label: "Balanced" },
  { value: "more", label: "More" },
];

/**
 * How much Scarlet checks with the editor: which kinds of cut a pass brings them, and how far down its order of the
 * repeats it would keep, by how likely each is a restart, they are asked to look. The same for every project, saved
 * as chosen.
 */
export function CheckInSettings() {
  const { value, busy, error, choose } = useServerSetting("checkIn");
  // Whether a pass saves its cuts a few at a time as it reads on, so the editor can start on the first ones sooner.
  const asItGoes = useServerSetting("cutsAsItGoes");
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
      <p className="transcription-status text-muted">Scarlet asks you about {CHECK_IN_KINDS[value]}, and {CHECK_IN_SHARE[value]} of the lines you said twice that it left in. The cuts are already in the video and wait in Needs review until you keep them.</p>
      {error && <InlineError>{error}</InlineError>}
      {asItGoes.value !== null && (
        <div className="flex items-center justify-between gap-4 border-t border-line px-5 py-3.5">
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-fg">Show a pass’s cuts as it goes</div>
            <p className="mt-0.5 text-[12px] text-muted">Scarlet saves a few cuts at a time as it reads on, so you can start on the first ones sooner.</p>
          </div>
          <Toggle checked={asItGoes.value} disabled={asItGoes.busy} label="Show a pass’s cuts as it goes" onChange={next => void asItGoes.choose(next)} />
        </div>
      )}
      {asItGoes.error && <InlineError>{asItGoes.error}</InlineError>}
    </section>
  );
}
