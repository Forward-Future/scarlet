import { trackSave } from "../../lib/pendingSaves";
import { useState, type ReactNode } from "react";
import type { ImportKitRequest, ImportKitResult, KitAction, KitPlan, KitPlanItem, KitPreference } from "@scarlet/shared";
import { errorMessage } from "../../lib/client";
import { computerApi } from "../../lib/computerApi";
import { diffLines } from "../../lib/textDiff";
import { PreferenceSelect } from "../../components/ui/PreferenceSelect";
import { InlineError, Modal, Segmented } from "../../components/ui/primitives";
import { ChangedText } from "../skills/SkillVersionDiff";
import { kinds, kitItemName, preferenceNames } from "./kitNames";

const actions: Array<{ value: KitAction; label: string }> = [
  { value: "add", label: "Keep both" },
  { value: "replace", label: "Replace mine" },
  { value: "skip", label: "Skip" },
];
const outcome: Record<KitAction, string> = {
  add: "Theirs comes in under a name of its own, and yours stays as it is.",
  replace: "Theirs takes the name. Your skill stays in its version history, and anything else of yours is kept as “old”.",
  skip: "Yours stays as it is, and theirs is left out.",
};
/** The lines that differ, with the two either side of each. */
const differing = (mine: string, theirs: string) =>
  diffLines(mine, theirs).filter((_, i, lines) => lines.slice(Math.max(0, i - 2), i + 3).some(line => line.changed));
type Take = "replace" | "append" | "keep";

/** What a kit would change here, for the editor to settle before anything does. */
export function KitReview({ path, plan, onClose, onDone }: { path: string; plan: KitPlan; onClose(): void; onDone(result: ImportKitResult): void }) {
  const of = (status: KitPlanItem["status"]) => plan.items.filter(item => item.status === status);
  const conflicts = of("conflict"), own = conflicts.filter(item => !item.stock);
  const [choices, setChoices] = useState<Record<string, KitAction>>(() => Object.fromEntries(plan.items.filter(item => item.status !== "same")
    // One as Scarlet shipped it has nothing of the editor's in it to keep.
    .map(item => [item.id, item.status === "update" || item.stock ? "replace" : "add"])));
  const [preferences, setPreferences] = useState<Partial<Record<KitPreference, Take>>>(() =>
    Object.fromEntries(plan.preferences.map(p => [p.key, p.selected ? "replace" : "keep"])));
  const [comparing, setComparing] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const choose = (ids: string[], action: KitAction) => setChoices({ ...choices, ...Object.fromEntries(ids.map(id => [id, action])) });
  const shared = own.length && own.every(item => choices[item.id] === choices[own[0]!.id]) ? choices[own[0]!.id] : undefined;
  const taken = Object.entries(preferences).filter(([, take]) => take !== "keep") as Array<[KitPreference, "replace" | "append"]>;
  const nothing = !taken.length && Object.values(choices).every(action => action === "skip");

  const bringIn = async () => {
    setBusy(true);
    setError("");
    try {
      onDone(await trackSave(computerApi().importKit({ path, digest: plan.digest, choices, preferences: Object.fromEntries(taken) as ImportKitRequest["preferences"] })));
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  const row = (item: KitPlanItem, note: string | undefined, control: ReactNode) => {
    const label = kitItemName(item), comparable = item.mine !== undefined && item.theirs !== undefined;
    return (
      <li key={item.id}>
        <div className="kit-row">
          {control}
          <span className="kit-row-words">
            <span className="kit-row-name">{label}</span>
            <span className="kit-row-about">{note ?? item.description ?? kinds[item.kind].one}</span>
          </span>
          {comparable && <button type="button" className="btn-quiet" aria-label={`Compare ${label}`} aria-expanded={comparing === item.id}
            onClick={() => setComparing(comparing === item.id ? "" : item.id)}>Compare</button>}
          {item.status === "conflict" && <PreferenceSelect compact label={label} value={choices[item.id]!} options={actions} disabled={busy} onChange={action => choose([item.id], action)} />}
        </div>
        {comparable && comparing === item.id && <div className="kit-diff skill-version-text" aria-label={`What differs in ${label}`}>
          <ChangedText lines={differing(item.mine!, item.theirs!)} />
        </div>}
      </li>
    );
  };
  const list = (title: string, items: KitPlanItem[], action: KitAction, note: (item: KitPlanItem) => string | undefined) => items.length > 0 && (
    <section aria-label={title}>
      <h3 className="kit-heading">{title}<span>{items.length}</span></h3>
      <ul className="card kit-list">{items.map(item => row(item, note(item),
        <input type="checkbox" aria-label={kitItemName(item)} checked={choices[item.id] !== "skip"} disabled={busy}
          onChange={e => choose([item.id], e.target.checked ? action : "skip")} />))}</ul>
    </section>
  );

  const same = of("same").length;
  return (
    <Modal open focusSelf width={680} title={`Import “${plan.name}”`} onClose={() => { if (!busy) onClose(); }} footer={<>
      <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>Cancel</button>
      <button type="button" className="btn-primary" disabled={busy || nothing} onClick={() => void bringIn()}>{busy ? "Importing…" : "Import"}</button>
    </>}>
      <div className="kit-page">
        {conflicts.length > 0 && (
          <section aria-label="Different from yours">
            <h3 className="kit-heading">Different from yours<span>{conflicts.length}</span></h3>
            {own.length > 0 && <div className="kit-preset">
              <Segmented label="For all of them" options={actions} value={shared} disabled={busy} onChange={action => choose(own.map(item => item.id), action)} />
              <p className="text-muted">{shared ? outcome[shared] : "Chosen one by one."}</p>
            </div>}
            <ul className="card kit-list">{conflicts.map(item => row(item, item.stock ? "Yours is the one Scarlet came with" : undefined, null))}</ul>
          </section>
        )}
        {list("Updates", of("update"), "replace", item => item.turns && `Turns it ${item.turns}`)}
        {list("New", of("new"), "add", () => undefined)}
        {same > 0 && <p className="text-muted">{same} already here, and left as {same === 1 ? "it is" : "they are"}.</p>}
        {plan.preferences.length > 0 && (
          <section aria-label="Preferences">
            <h3 className="kit-heading">Preferences</h3>
            <ul className="card kit-list">{plan.preferences.map(({ key, mine, theirs }) => (
              <li key={key} className="kit-row">
                <span className="kit-row-words">
                  <span className="kit-row-name">{preferenceNames[key]}</span>
                  <span className="kit-row-about">Yours: {mine || "none"}</span>
                  <span className="kit-row-about">Theirs: {theirs || "none"}</span>
                </span>
                <PreferenceSelect compact label={preferenceNames[key]} value={preferences[key]!} disabled={busy}
                  options={[{ value: "keep", label: "Keep mine" }, { value: "replace", label: "Use theirs" },
                    ...(key === "talkingToYou" && mine && theirs ? [{ value: "append" as const, label: "Add to mine" }] : [])]}
                  onChange={take => setPreferences({ ...preferences, [key]: take })} />
              </li>
            ))}</ul>
          </section>
        )}
        {plan.missingFonts.length > 0 && <p className="kit-row-note">Not installed on this computer: {plan.missingFonts.join(", ")}. Styles that use {plan.missingFonts.length === 1 ? "it" : "them"} show another font until you install {plan.missingFonts.length === 1 ? "it" : "them"}.</p>}
        <InlineError>{error}</InlineError>
      </div>
    </Modal>
  );
}
