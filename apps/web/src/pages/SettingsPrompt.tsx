import { useId, useLayoutEffect, useRef, useState, type ClipboardEventHandler, type ReactNode, type RefObject } from "react";
import type { Task } from "@scarlet/shared";
import { DictationRetry, MicButton } from "../components/agent/MicButton";
import { SkillCommandInput } from "../components/agent/SkillCommandInput";
import { useDictationMic, useRecordingGuard } from "../components/agent/useDictationMic";
import { Icon, InlineError, Spinner } from "../components/ui/primitives";
import { computerApi } from "../lib/computerApi";
import { localApi } from "../lib/client";
import { useVoiceHold } from "../lib/hotkeys";
import { draftText, useMessageDraft } from "../lib/localChoice";
import { trackSave } from "../lib/pendingSaves";
import { useSpeech } from "../lib/speech";

interface Props {
  draftKey: string;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  sendButton: RefObject<HTMLButtonElement | null>;
  label: string;
  placeholder: string;
  edit?: Pick<Task, "id" | "state" | "question" | "questionAt">;
  attachmentIds?: string[];
  disabled: boolean;
  busy: boolean;
  spinning?: boolean;
  canSend: boolean;
  onSend(): Promise<void>;
  clearError(): void;
  onStart?(): void;
  onPaste?: ClipboardEventHandler<HTMLDivElement>;
  children?: ReactNode;
}

/** The same message box for skills, styles and Learn. Each page owns its normal send,
 * including any files to upload and whether this message answers a question. */
export function SettingsPrompt({ draftKey, inputRef, sendButton, label, placeholder, edit, attachmentIds,
  disabled, busy, spinning = busy, canSend, onSend, clearError, onStart, onPaste, children }: Props) {
  const id = useId();
  const [value, change] = useMessageDraft(draftKey);
  const [error, setError] = useState("");
  const [recording, setRecording] = useState(false);
  const [pending, setPending] = useState<{ draft: string; files: string }>();
  const delivered = useRef<{ before: string; after: string }>(undefined);
  const client = computerApi();
  const remote = client !== localApi();
  const speech = useSpeech(text => {
    // Read the latest text, including words typed while transcription was running.
    const before = draftText(draftKey) ?? "";
    const after = before.trim() ? `${before.trimEnd()} ${text}` : text;
    delivered.current = { before, after };
    change(after);
  }, setError, client);
  const mic = useDictationMic(remote, error, speech);
  useRecordingGuard(recording || speech.canRetry);
  useVoiceHold(draftKey);
  const voice = recording || speech.busy;
  const blocked = disabled || busy;
  const question = edit?.state === "waiting_for_user" ? edit.question : null;
  const destination = JSON.stringify([edit?.id, question, edit?.questionAt]);
  const files = JSON.stringify(attachmentIds ?? []);
  const started = useRef(destination);

  // Send through the page only once the full transcript has reached the same draft.
  // Changes to the question, attachments or words leave it for review instead.
  useLayoutEffect(() => {
    if (pending && (blocked || pending.files !== files || started.current !== destination)) {
      setPending(undefined);
      return;
    }
    if (voice) return;
    const result = delivered.current;
    delivered.current = undefined;
    if (pending) setPending(undefined);
    if (!result || result.after !== value) return;
    if (pending && pending.draft === result.before && canSend) {
      void onSend();
    } else {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(value.length, value.length);
    }
  });

  const clear = () => {
    clearError();
    setError("");
    speech.clearRetry();
  };
  const submit = () => {
    if (voice || blocked || !canSend) return;
    clear();
    void onSend();
  };
  return <>
    <InlineError>{error && <>{error} {!voice && !busy && <DictationRetry speech={speech} onRetry={() => {
      setError("");
      void trackSave(speech.retry());
    }} />}</>}</InlineError>
    <div className={`composer-box settings-prompt${voice && !value ? " is-voice-only" : ""}`} onPaste={onPaste}>
      <div className="composer-row">
        <SkillCommandInput inputRef={inputRef} id={id} value={value} skills={[]} plain disabled={disabled}
          ariaLabel={question ? "Answer Scarlet" : label} placeholder={question ? "Answer Scarlet…" : placeholder}
          onChange={text => { clear(); change(text); }} onSubmit={submit} />
      </div>
      <div className="composer-actions">
        {!voice && children}
        <MicButton {...mic} label="Dictate" prompt followHold preferWav={!remote}
          disabled={blocked || speech.busy || speech.signingIn}
          onStart={() => {
            clear();
            started.current = destination;
            setPending(undefined);
            delivered.current = undefined;
            onStart?.();
            void client.warmSpeech?.()?.catch(() => {});
          }}
          onRecording={setRecording} onError={setError}
          onResult={clip => void trackSave(speech.handle(clip))}
          sending={!!pending}
          onSend={blocked || started.current !== destination ? undefined : () => setPending({ draft: value, files })} />
        {spinning && !voice && <Spinner className="size-3.5 shrink-0" />}
        {!voice && <button ref={sendButton} type="button" className="btn-primary composer-send shrink-0"
          aria-label="Send" title="Send" disabled={blocked || !canSend} onClick={submit}>
          <Icon name="arrow" size={19} />
        </button>}
      </div>
    </div>
  </>;
}
