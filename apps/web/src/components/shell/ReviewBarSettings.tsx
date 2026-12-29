import { REVIEW_BAR_ASSET_COLORS, useUiStore } from "../../stores/ui";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { Icon, Toggle } from "../ui/primitives";

const colors = REVIEW_BAR_ASSET_COLORS.map(color => ({
  ...color,
  icon: <span aria-hidden className="h-1 w-full rounded-sm" style={{ backgroundColor: color.value }} />,
}));

export function ReviewBarSettings() {
  const show = useUiStore(s => s.showReviewBar);
  const setShow = useUiStore(s => s.setShowReviewBar);
  const color = useUiStore(s => s.reviewBarAssetColor);
  const setColor = useUiStore(s => s.setReviewBarAssetColor);
  return (
    <section className="card transcription-preferences" aria-labelledby="review-bar-heading">
      <div className="flex items-center justify-between gap-5 px-5 pt-[18px] pb-4">
        <div className="transcription-heading">
          <span className="transcription-glyph"><Icon name="film" size={22} /></span>
          <div>
            <h2 id="review-bar-heading">Review bar</h2>
            <p>Red marks show unseen edits. Watched sections clear when you send your next message.</p>
          </div>
        </div>
        <Toggle label="Show review bar" checked={show} onChange={setShow} />
      </div>
      {show && (
        <div className="transcription-status justify-between">
          <label htmlFor="review-bar-asset-color">Color for motion graphics, B-roll and other assets</label>
          <PreferenceSelect compact id="review-bar-asset-color" value={color} options={colors} onChange={setColor} />
        </div>
      )}
    </section>
  );
}
