import { useRef } from "react";
import { Icon } from "../ui/primitives";

export function ComposerAttach({ onAttach, disabled, full }: { onAttach(files: File[]): void; disabled?: boolean; full?: boolean }) {
  const picker = useRef<HTMLInputElement>(null);
  const title = full ? "Remove an attachment to add another file" : "Attach files";
  return <>
    <button type="button" className="composer-attach" title={title} aria-label="Attach files"
      disabled={disabled || full} onClick={() => picker.current?.click()}>
      <Icon name="plus" size={19} />
    </button>
    <input ref={picker} type="file" multiple hidden disabled={disabled || full} onChange={event => {
      const files = Array.from(event.currentTarget.files ?? []);
      // Allow choosing the same file again after removing it from the draft.
      event.currentTarget.value = "";
      if (files.length) onAttach(files);
    }} />
  </>;
}
