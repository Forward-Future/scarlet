import { useUiStore } from "../../stores/ui";
import { Icon, Toggle } from "../ui/primitives";

export function ProjectTabsSettings() {
  const show = useUiStore(s => s.showProjectTabs);
  const setShow = useUiStore(s => s.setShowProjectTabs);
  return (
    <section className="card transcription-preferences" aria-labelledby="project-tabs-heading">
      <div className="flex items-center justify-between gap-5 px-5 pt-[18px] pb-4">
        <div className="transcription-heading">
          <span className="transcription-glyph"><Icon name="library" size={22} /></span>
          <div>
            <h2 id="project-tabs-heading">Project tabs and grid</h2>
            <p>Open projects in tabs and use Grid to preview up to four at once.</p>
          </div>
        </div>
        <Toggle label="Project tabs and grid" checked={show} onChange={setShow} />
      </div>
    </section>
  );
}
