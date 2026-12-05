import { useState } from "react";
import { ALPHA_FEATURES, WORKSPACE_FEATURES, type AlphaFeatureId, type AlphaFeatureMeta, type AlphaFeatures } from "@scarlet/shared";
import { errorMessage } from "../../lib/client";
import { computerApi } from "../../lib/computerApi";
import { useUiStore } from "../../stores/ui";
import { Chip, InlineError, SectionTitle, Toggle } from "../ui/primitives";

type CardKind = "workspace" | "alpha";

export function AlphaSettings() {
  const features = useUiStore(s => s.alphaFeatures);
  const setAlphaFeatures = useUiStore(s => s.setAlphaFeatures);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ card: CardKind; message: string } | null>(null);

  if (WORKSPACE_FEATURES.length === 0 && ALPHA_FEATURES.length === 0) return null;

  async function toggle(card: CardKind, id: AlphaFeatureId, enabled: boolean) {
    const previous = features;
    const next: AlphaFeatures = { ...features, [id]: enabled };
    setAlphaFeatures(next);
    setSaving(true);
    setError(null);
    try {
      const { settings } = await computerApi().updateSettings({ alphaFeatures: next });
      setAlphaFeatures(settings.alphaFeatures);
    } catch (err) {
      setAlphaFeatures(previous);
      setError({ card, message: errorMessage(err) });
    } finally {
      setSaving(false);
    }
  }

  const renderList = (card: CardKind, items: readonly AlphaFeatureMeta[]) => (
    <ul className="divide-y divide-line/60">
      {items.map(feature => (
        <li key={feature.id} className="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0">
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-fg">{feature.name}</div>
            <p className="mt-0.5 text-[12px] text-muted">{feature.description}</p>
          </div>
          <Toggle
            checked={!!features[feature.id]}
            disabled={saving}
            label={feature.name}
            onChange={v => void toggle(card, feature.id, v)}
          />
        </li>
      ))}
    </ul>
  );

  return (
    <>
      {WORKSPACE_FEATURES.length > 0 && (
        <section className="card p-5" aria-label="Workspace" id="workspace">
          <SectionTitle>Workspace</SectionTitle>
          {renderList("workspace", WORKSPACE_FEATURES)}
          <InlineError>{error?.card === "workspace" ? error.message : ""}</InlineError>
        </section>
      )}
      {ALPHA_FEATURES.length > 0 && (
        <section className="card p-5" aria-label="Alpha features" id="alpha">
          <SectionTitle right={<Chip>Alpha</Chip>}>Alpha features</SectionTitle>
          <p className="text-[12.5px] text-muted mb-4">
            Try early features before they roll out to everyone. Everything here is off by default.
          </p>
          {renderList("alpha", ALPHA_FEATURES)}
          <InlineError>{error?.card === "alpha" ? error.message : ""}</InlineError>
        </section>
      )}
    </>
  );
}
