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
  auto: "Uses an instant, zero-extra-space clone on the same drive when supported, or leaves files in place on other drives without duplicating them.",
  link: "Leaves local files where they already live on disk instead of copying them into Scarlet’s library. If you move or rename a file later, you can locate it from Media.",
  copy: "Copies every local file you add into Scarlet’s project library so projects stay self-contained even if the original files are moved or deleted.",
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
            <p>How Scarlet stores local files you add to a project.</p>
          </div>
        </div>
        <div className="min-w-0">
          <label className="label" htmlFor="media-storage">When adding files</label>
          <PreferenceSelect id="media-storage" value={value} disabled={busy} options={options} onChange={next => void choose(next)} />
        </div>
      </div>
      <p className="transcription-status text-muted">{descriptions[value]}</p>
      {error && <InlineError>{error}</InlineError>}
    </section>
  );
}
