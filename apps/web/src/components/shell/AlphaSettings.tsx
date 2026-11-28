import { useState } from "react";
import { ALPHA_FEATURES, DEFAULT_ALPHA_FEATURES, type AlphaFeatureId, type AlphaFeatures } from "@scarlet/shared";
import { api, errorMessage } from "../../lib/client";
import { isPublicReleaseBuild, useUiStore } from "../../stores/ui";
import { Chip, InlineError, SectionTitle, Toggle } from "../ui/primitives";

/**
 * Advanced → Alpha features: hidden on public releases until unlocked (5 clicks on the version number in About),
 * and visible automatically on local development builds. Every switch defaults to off so public behavior stays untouched.
 */
export function AlphaSettings() {
  const unlocked = useUiStore(s => s.alphaUnlocked);
  const features = useUiStore(s => s.alphaFeatures);
  const setAlphaFeatures = useUiStore(s => s.setAlphaFeatures);
  const lockAlpha = useUiStore(s => s.lockAlpha);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  if (!unlocked) return null;

  async function toggle(id: AlphaFeatureId, enabled: boolean) {
    const previous = features;
    const next: AlphaFeatures = { ...features, [id]: enabled };
    setAlphaFeatures(next);
    setSaving(true);
    setError("");
    try {
      const { settings } = await api.updateSettings({ alphaFeatures: next });
      setAlphaFeatures(settings.alphaFeatures);
    } catch (err) {
      setAlphaFeatures(previous);
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function hideAlpha() {
    setSaving(true);
    setError("");
    try {
      const { settings } = await api.updateSettings({ alphaFeatures: { ...DEFAULT_ALPHA_FEATURES } });
      setAlphaFeatures(settings.alphaFeatures);
      lockAlpha();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  const publicBuild = isPublicReleaseBuild();

  return (
    <section className="card p-5" aria-label="Alpha features" id="alpha">
      <SectionTitle right={<Chip>Alpha</Chip>}>Alpha features</SectionTitle>
      <p className="text-[12.5px] text-muted mb-4">
        Test early features before releasing them publicly. Everything here is hidden and off by default for public users.
      </p>
      <ul className="divide-y divide-line/60">
        {ALPHA_FEATURES.map(feature => (
          <li key={feature.id} className="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-fg">{feature.name}</div>
              <p className="mt-0.5 text-[12px] text-muted">{feature.description}</p>
            </div>
            <Toggle
              checked={!!features[feature.id]}
              disabled={saving}
              label={feature.name}
              onChange={v => void toggle(feature.id, v)}
            />
          </li>
        ))}
      </ul>
      <InlineError>{error}</InlineError>
      {publicBuild && (
        <div className="mt-4 pt-3 border-t border-line/60 flex justify-end">
          <button type="button" className="btn-quiet text-[12px]" disabled={saving} onClick={() => void hideAlpha()}>
            Turn off &amp; hide alpha settings
          </button>
        </div>
      )}
    </section>
  );
}
