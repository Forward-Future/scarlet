import { getLocale, setLocale, LOCALE_LABELS, type Locale } from "../../lib/i18n";
import { Icon } from "../ui/primitives";
import { PreferenceSelect } from "../ui/PreferenceSelect";

const options = (Object.keys(LOCALE_LABELS) as Locale[]).map(value => ({ value, label: LOCALE_LABELS[value] }));

/** The interface language. Changing it saves the choice and reloads, so every translated string is rendered again. */
export function LanguageSettings() {
  const locale = getLocale();
  return (
    <section className="card transcription-preferences" aria-labelledby="language-heading">
      <div className="transcription-header">
        <div className="transcription-heading">
          <span className="transcription-glyph"><Icon name="settings" size={22} /></span>
          <div>
            <h2 id="language-heading">Language</h2>
            <p>Choose the language Scarlet speaks in. Changing it reloads the window.</p>
          </div>
        </div>
      </div>
      <div className="flex items-center gap-3">
        <span className="text-[13px]">Interface language</span>
        <PreferenceSelect id="ui-language" value={locale} options={options} onChange={value => setLocale(value as Locale)} />
      </div>
    </section>
  );
}
