import { useLayoutEffect, useRef } from "react";
import { canonicalTranscriptionLanguage, MAX_SECONDARY_TRANSCRIPTION_LANGUAGES, otherTranscriptionLanguages } from "@scarlet/shared";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { Icon } from "../ui/primitives";

// Recording languages listed at https://elevenlabs.io/docs/overview/capabilities/speech-to-text.
// The service accepts both ISO 639-1 and ISO 639-3, so use the two-letter code where available.
const languageCodes = [
  "af", "am", "ar", "as", "ast", "az", "be", "bg", "bn", "bs", "ca", "ceb", "cs", "cy", "da", "de",
  "el", "en", "es", "et", "fa", "ff", "fi", "fil", "fr", "ga", "gl", "gu", "ha", "he", "hi", "hr",
  "hu", "hy", "id", "ig", "is", "it", "ja", "jv", "ka", "kea", "kk", "km", "kn", "ko", "ku", "ky",
  "lb", "lg", "ln", "lo", "lt", "luo", "lv", "mi", "mk", "ml", "mn", "mr", "ms", "mt", "my", "ne",
  "nl", "no", "nso", "ny", "oc", "or", "pa", "pl", "ps", "pt", "ro", "ru", "sd", "si", "sk", "sl",
  "sn", "so", "sr", "sv", "sw", "ta", "te", "tg", "th", "tr", "uk", "umb", "ur", "uz", "vi", "wo",
  "xh", "yo", "yue", "zh", "zu",
];
const languageNames = new Intl.DisplayNames("en", { type: "language", fallback: "none" });
const languageOverrides: Record<string, string> = { bn: "Bengali", ny: "Chichewa", zh: "Mandarin Chinese" };
const languageName = (code: string) => languageOverrides[code] ?? languageNames.of(code) ?? `Unknown language (${code})`;
const languageOptions = languageCodes.map(value => ({ value, label: languageName(value) }))
  .sort((a, b) => a.label.localeCompare(b.label, "en"));

export function TranscriptionLanguageHints({ languages = [], primaryLanguage = "", busy, onChange }: {
  languages?: string[];
  primaryLanguage?: string;
  busy: boolean;
  onChange(languages: string[]): void;
}) {
  const section = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef(false);
  const otherLanguages = otherTranscriptionLanguages(languages, primaryLanguage);
  const selected = otherLanguages.map(canonicalTranscriptionLanguage);
  const primary = canonicalTranscriptionLanguage(primaryLanguage);
  const options = languageOptions.filter(option => option.value !== primary && !selected.includes(option.value));
  const atLimit = otherLanguages.length >= MAX_SECONDARY_TRANSCRIPTION_LANGUAGES;

  // Saving temporarily disables the settings, and removing a language unmounts its button.
  useLayoutEffect(() => {
    if (busy || !restoreFocus.current) return;
    restoreFocus.current = false;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected && !active.matches(":disabled")) return;
    (section.current?.querySelector<HTMLElement>("input:not(:disabled)") ??
      section.current?.querySelector<HTMLElement>("li:last-child button"))?.focus();
  }, [busy, languages]);

  function save(next: string[]) {
    restoreFocus.current = !!section.current?.contains(document.activeElement);
    onChange(next);
  }

  return (
    <div ref={section} className="min-w-0">
      <label className="mb-1 block font-medium text-fg" htmlFor="tr-other-languages">Other languages in this recording</label>
      <PreferenceSelect id="tr-other-languages" searchable value="" options={options} disabled={busy || atLimit}
        valueLabel={atLimit ? `${MAX_SECONDARY_TRANSCRIPTION_LANGUAGES} languages maximum` : "Add a language"}
        onChange={code => save([...otherLanguages, code])} />
      {selected.length > 0 && <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="Selected languages">
        {selected.map(code => {
          const name = languageName(code);
          return (
            <li key={code} className="inline-flex items-center gap-1 rounded-md border border-line bg-bg px-2 py-0.5 text-xs text-fg">
              <span>{name}</span>
              <button type="button" className="rounded p-1 text-muted hover:bg-raised hover:text-fg" aria-label={`Remove ${name}`}
                title={`Remove ${name}`} disabled={busy}
                onClick={() => save(otherLanguages.filter(saved => canonicalTranscriptionLanguage(saved) !== code))}><Icon name="x" size={10} /></button>
            </li>
          );
        })}
      </ul>}
    </div>
  );
}
