import type { MediaStorageMode } from "@scarlet/shared";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { Icon, InlineError } from "../ui/primitives";
import { useServerSetting } from "./useServerSetting";

const options: { value: MediaStorageMode; label: string }[] = [
  { value: "auto", label: "Automatic" },
  { value: "link", label: "Leave files in place" },
  { value: "copy", label: "Copy to library" },
];

const descriptions: Record<MediaStorageMode, string> = {
  auto: "Takes no extra space. Files on the same drive are cloned when the drive allows it; others stay where they are.",
  link: "Files stay where they are. If you move or rename one later, locate it from Media.",
  copy: "Every file is copied into Scarlet’s library, so a project keeps working if the originals move or are deleted.",
};

/**
 * How Scarlet stores local footage when added to a project. The same for every project, saved as chosen.
 */
export function MediaStorageSettings() {
  const { value, busy, error, choose } = useServerSetting("mediaStorage");
  if (!value) return error ? <InlineError>{error}</InlineError> : null;
  return (
    <section className="card transcription-preferences media-storage-preferences" aria-labelledby="media-storage-heading">
      <div className="transcription-header">
        <div className="transcription-heading">
          <span className="transcription-glyph"><Icon name="film" size={22} /></span>
          <div>
            <h2 id="media-storage-heading">Imported footage</h2>
            <p>{descriptions[value]}</p>
          </div>
        </div>
        <div className="min-w-0">
          <PreferenceSelect id="media-storage" label="Imported footage" value={value} disabled={busy} options={options} onChange={next => void choose(next)} />
        </div>
      </div>
      {error && <InlineError>{error}</InlineError>}
    </section>
  );
}
