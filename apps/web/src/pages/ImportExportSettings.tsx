import { useState } from "react";
import type { KitPlan } from "@scarlet/shared";
import { Icon, InlineError } from "../components/ui/primitives";
import { errorMessage } from "../lib/client";
import { computerApi } from "../lib/computerApi";
import { desktop } from "../lib/desktop";
import { useFileDropTarget } from "../lib/uiHooks";
import { useLutsStore } from "../stores/luts";
import { useSkillsStore } from "../stores/skills";
import { useStyleGuidesStore } from "../stores/styleGuides";
import { ExportDialog } from "./kits/ExportDialog";
import { ImportHistory } from "./kits/ImportHistory";
import { KitReview } from "./kits/KitReview";

export function ImportExportSettings({ onChanged }: { onChanged(): void }) {
  const [opening, setOpening] = useState(false);
  const [review, setReview] = useState<{ path: string; plan: KitPlan } | null>(null);
  const [exporting, setExporting] = useState(false);
  const [history, setHistory] = useState(false);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ message: string; path?: string } | null>(null);

  const changed = () => {
    void useSkillsStore.getState().load();
    void useStyleGuidesStore.getState().load();
    void useLutsStore.getState().load();
    onChanged();
  };
  const open = async (dropped?: string) => {
    if (opening || review || exporting) return;
    setError("");
    setOpening(true);
    try {
      const path = dropped ?? await desktop.pickFile("Import skills, styles and preferences");
      if (path) {
        setResult(null);
        setReview({ path, plan: await computerApi().inspectKit(path) });
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setOpening(false);
    }
  };
  const { over, dropProps } = useFileDropTarget(paths => { if (paths[0]) void open(paths[0]); }, () => undefined,
    { ignoreChildLeave: true, enabled: !opening && !review && !exporting });

  return (
    <section id="import-export" className={`card transcription-preferences${over ? " is-dropping" : ""}`} aria-labelledby="import-export-heading">
      <div {...dropProps} className="transcription-header">
        <div className="transcription-heading">
          <span className="transcription-glyph"><Icon name="export" size={22} /></span>
          <div>
            <h2 id="import-export-heading">Import &amp; Export</h2>
            <p>{over ? "Drop the file here to review it." : "Share skills, styles and preferences in one file."}</p>
          </div>
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="btn-ghost" disabled={opening} onClick={() => void open()}>{opening ? "Opening…" : "Import…"}</button>
          <button type="button" className="btn-ghost" disabled={opening} onClick={() => { setError(""); setExporting(true); }}>Export…</button>
        </div>
      </div>
      {result && <p role="status" className="kit-said">
        <Icon name="check" size={13} /> {result.message}
        {result.path && <button type="button" className="btn-quiet" onClick={() => void desktop.revealPath(result.path!).catch(e => setError(errorMessage(e)))}>Show file</button>}
      </p>}
      <InlineError>{error}</InlineError>
      <button type="button" className="import-history-toggle" aria-expanded={history} onClick={() => setHistory(!history)}>
        <Icon name={history ? "down" : "chevron"} size={13} /> Import history
      </button>
      {history && <ImportHistory key={revision} onChanged={() => { setResult(null); changed(); }} />}
      {exporting && <ExportDialog onClose={() => setExporting(false)} onSaved={(path, left) => {
        setExporting(false);
        setResult({ path, message: `Saved ${path.split(/[\\/]/).at(-1)}${left ? `, without ${left}` : ""}` });
      }} />}
      {review && <KitReview {...review} onClose={() => setReview(null)} onDone={({ added, updated }) => {
        setResult({ message: `Imported from “${review.plan.name}” · ${added} added, ${updated} updated` });
        setReview(null);
        setRevision(n => n + 1);
        changed();
      }} />}
    </section>
  );
}
