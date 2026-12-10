import { Icon, InlineError, Toggle } from "../ui/primitives";
import { useServerSetting } from "./useServerSetting";

export function PromptSuggestionsSettings() {
  const { value, busy, error, choose } = useServerSetting("promptSuggestions");
  if (value == null) return error ? <InlineError>{error}</InlineError> : null;
  return (
    <section className="card transcription-preferences" aria-labelledby="prompt-suggestions-heading">
      <div className="flex items-center justify-between gap-5 px-5 pt-[18px] pb-4">
        <div className="transcription-heading">
          <span className="transcription-glyph"><Icon name="pencil" size={22} /></span>
          <div>
            <h2 id="prompt-suggestions-heading">Prompt suggestions</h2>
            <p>After replying, Scarlet can suggest your next message. Press Tab to use it or type your own.</p>
          </div>
        </div>
        <Toggle checked={value} disabled={busy} label="Prompt suggestions" onChange={next => void choose(next)} />
      </div>
      {error && <InlineError>{error}</InlineError>}
    </section>
  );
}
