import { useEffect, useState } from "react";
import type { NarrationConnection as Status, NarrationPage } from "@scarlet/shared";
import { errorMessage, IS_MOCK, localRequest } from "../../lib/client";
import { ConnectionState } from "./ConnectionState";
import { trackSave } from "../../lib/pendingSaves";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { ConfirmDialog, InlineError, Spinner, Toggle } from "../ui/primitives";

type Connected = { status: Status; voices: NarrationPage; models: NarrationPage };
const options = (page?: NarrationPage) => page?.items.map(item => ({ value: item.id, label: item.name })) ?? [];
const named = (page: NarrationPage | undefined, id: string) => !!page?.items.some(item => item.id === id);
const post = <T,>(action: string, body: unknown) => localRequest<T>("POST", "/narration/" + action, body);
/** How many pages of voices to read for the saved one's name. A voice deleted from the account is on none of them. */
const NAME_PAGES = 10;

export function NarrationConnection() {
  const [status, setStatus] = useState<Status>();
  const [voices, setVoices] = useState<NarrationPage>();
  const [models, setModels] = useState<NarrationPage>();
  /** The saved voice as a page after the ones listed names it. It has no name if it was on none of them. */
  const [later, setLater] = useState<{ id: string; name?: string }>();
  const [editing, setEditing] = useState(false);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (IS_MOCK) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function read() {
      setBusy(true);
      setError("");
      const next = await localRequest<Status>("GET", "/narration/status", undefined, { signal });
      if (signal.aborted) return;
      setStatus(next);
      setVoices(undefined);
      setModels(undefined);
      setLater(undefined);
      if (!next.connected) return;
      const page = (list: string) => localRequest<NarrationPage>("POST", "/narration/options", { list, revision: next.revision }, { signal });
      const [voiceList, modelList] = await Promise.all([page("voices"), page("models")]);
      if (!signal.aborted) { setVoices(voiceList); setModels(modelList); }
    }
    void read().catch(e => { if (!signal.aborted) setError(errorMessage(e)); })
      .finally(() => { if (!signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [reload]);

  // Only the ID is saved, and its voice can be on a page after the first. The card stays in use while the name is read, so
  // the list gains that one voice: whole pages would push More voices away under the pointer. Saving a choice changes the
  // connection, so the reading stops for it and starts again after.
  const voiceId = status?.voiceId;
  const naming = !busy && !error && !!voiceId && !!voices?.nextCursor && !named(voices, voiceId) && later?.id !== voiceId;
  useEffect(() => {
    if (!naming) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function readOn(id: string) {
      let name: string | undefined, cursor = voices?.nextCursor;
      for (let pages = 1; pages < NAME_PAGES && cursor && !name; pages++) {
        const next = await localRequest<NarrationPage>("POST", "/narration/options", { list: "voices", revision: status?.revision, cursor }, { signal });
        if (signal.aborted) return;
        name = next.items.find(item => item.id === id)?.name;
        cursor = next.nextCursor;
      }
      setLater({ id, name });
    }
    void readOn(voiceId!).catch(e => { if (!signal.aborted) setError(errorMessage(e)); });
    return () => controller.abort();
  }, [naming, voiceId, voices, status?.revision]);
  const listed = voices && later?.name && !named(voices, later.id) ? { ...voices, items: [...voices.items, { id: later.id, name: later.name }] } : voices;

  async function act(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await work(); }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  const update = (change: Pick<Status, "voiceId" | "modelId" | "allowExternal">) => void act(async () => {
    const { revision, voiceId, modelId, allowExternal } = status!;
    setStatus(await trackSave(post<Status>("preferences", { revision, voiceId, modelId, allowExternal, ...change })));
  });

  // Until the name has come, the field says what it holds and never the ID.
  const nameless = (page: NarrationPage | undefined, id: string | undefined, words: string, loading = busy) =>
    id && !named(page, id) ? loading ? "Loading…" : words : undefined;

  return <section className="card transcription-preferences" aria-label="ElevenLabs narration">
    <div className="flex items-center gap-3 flex-wrap">
      <div className="transcription-heading min-w-0 flex-1 basis-48">
        <span className="transcription-glyph" aria-hidden><svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
          <rect x="5" y="3" width="5" height="18" /><rect x="14" y="3" width="5" height="18" />
        </svg></span>
        <div className="min-w-0">
          <h2>ElevenLabs narration</h2>
          <p className="leading-5 text-muted">Each take sends your script to ElevenLabs and uses your credits.</p>
        </div>
      </div>
      {IS_MOCK ? <span className="text-xs text-muted">Connect in your own library.</span>
        : !status ? !error && <Spinner className="size-4" />
        : status.connected ? <button type="button" className="btn-ghost" disabled={busy} onClick={() => setAsking(true)}>Disconnect</button>
        : !editing && <button type="button" className="btn-primary" onClick={() => setEditing(true)}>Connect ElevenLabs</button>}
    </div>
    {!IS_MOCK && status && !editing && <div className="transcription-status text-muted">
      <ConnectionState connected={status.connected} />
    </div>}
    {editing && <form className="space-y-3" onSubmit={event => {
      event.preventDefault();
      const input = event.currentTarget.elements.namedItem("key") as HTMLInputElement;
      const apiKey = input.value.trim();
      if (!apiKey || busy) return;
      input.value = "";
      void act(async () => {
        const result = await trackSave(post<Connected>("connect", { apiKey }));
        setEditing(false);
        setStatus(result.status);
        setVoices(result.voices);
        setModels(result.models);
      });
    }}>
      <div className="flex gap-2 items-center flex-wrap">
        <input name="key" className="field min-w-48 flex-1 text-[13px]" type="password" autoFocus autoComplete="off"
          aria-label="ElevenLabs API key" placeholder="ElevenLabs API key" required spellCheck={false} disabled={busy} maxLength={512} />
        <button className="btn-ghost" type="button" disabled={busy} onClick={() => { setEditing(false); setError(""); }}>Cancel</button>
        <button className="btn-primary" type="submit" disabled={busy}>{busy ? "Connecting…" : "Connect"}</button>
      </div>
      <p className="text-xs leading-5 text-muted">Use a key with text-to-speech access and permission to read voices and models. Scarlet encrypts it on this computer. Models never receive the key.</p>
    </form>}
    {status?.connected && <>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="min-w-0">
          <label className="label" htmlFor="narration-voice">Default voice</label>
          <PreferenceSelect id="narration-voice" value={voiceId ?? ""} valueLabel={nameless(listed, voiceId, "Saved voice", busy || naming)} disabled={busy}
            options={[{ value: "", label: "Choose per request" }, ...options(listed)]} onChange={value => update({ voiceId: value || undefined })}
            more={voices?.nextCursor ? { label: "More voices", onPick: () => void act(async () => {
              const next = await post<NarrationPage>("options", { list: "voices", revision: status.revision, cursor: voices.nextCursor });
              setVoices({ ...next, items: [...voices.items, ...next.items] });
            }) } : undefined} />
        </div>
        <div className="min-w-0">
          <label className="label" htmlFor="narration-model">Default speech model</label>
          <PreferenceSelect id="narration-model" value={status.modelId ?? ""} valueLabel={nameless(models, status.modelId, "Saved speech model")} disabled={busy}
            options={[{ value: "", label: "Choose per request" }, ...options(models)]} onChange={value => update({ modelId: value || undefined })} />
        </div>
      </div>
      <div className="flex items-center justify-between gap-4 border-t border-line pt-4">
        <div><p className="text-[13px]">Allow external tools to make narration</p>
          <p className="text-xs text-muted mt-1 max-w-xl">Connected MCP clients on this computer can read your voice and dictionary lists and spend credits on new takes.</p></div>
        <Toggle label="Allow external tools to make narration" disabled={busy} checked={!!status.allowExternal} onChange={allowExternal => update({ allowExternal })} />
      </div>
    </>}
    <InlineError>{error}</InlineError>
    {error && !editing && <button type="button" className="btn-ghost justify-self-start" disabled={busy} onClick={() => setReload(n => n + 1)}>Refresh connection</button>}
    <ConfirmDialog open={asking} onClose={() => setAsking(false)} title="Disconnect ElevenLabs narration?" confirmLabel="Disconnect"
      body="Scarlet will forget the narration key on this computer. Your saved takes will stay in their projects."
      onConfirm={() => {
        setAsking(false);
        void act(async () => {
          setStatus(await trackSave(post<Status>("disconnect", { revision: status?.revision })));
          setVoices(undefined);
          setModels(undefined);
          setLater(undefined);
        });
      }} />
  </section>;
}
