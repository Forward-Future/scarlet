import type { ReactNode } from "react";
import { ErrorState, Loading } from "../components/ui/primitives";

/** Error or loading fallback with the back toolbar for a settings editor page (skill, style, or learn study). */
export function EditorLoadState({ back, drag, error, errorTitle, loadingLabel, onRetry }: {
  back: ReactNode;
  drag: string | undefined;
  error?: string | null;
  errorTitle: string;
  loadingLabel: string;
  onRetry: () => void;
}) {
  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="skill-editor-toolbar" data-tauri-drag-region={drag}>{back}</div>
      {error ? <ErrorState title={errorTitle} body={error} onRetry={onRetry} /> : <Loading label={loadingLabel} />}
    </div>
  );
}

/** Quick-reply buttons for a clarifying question's preset choices. */
export function QuestionChoices({ choices, onChoose }: { choices?: readonly string[]; onChoose: (choice: string) => void }) {
  if (!choices?.length) return null;
  return (
    <div className="flex flex-wrap gap-1.5 mt-2">
      {choices.map(choice => (
        <button key={choice} type="button" className="btn-ghost max-w-full whitespace-normal text-left leading-snug text-[12px] py-1 px-2.5" onClick={() => onChoose(choice)}>
          {choice}
        </button>
      ))}
    </div>
  );
}
