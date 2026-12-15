import type { ScarletClient } from "@scarlet/shared";
import { imageDimensions } from "./image-dimensions.js";

/** A reference is a copied still chosen for this style. Never open a path or the project it came from. */
export async function readStyleColorReference(
  client: Pick<ScarletClient, "styleGuide" | "readStyleGuideAsset">, styleGuideId: string, assetId: string,
): Promise<{ mime: string; data: string }> {
  const { styleGuide } = await client.styleGuide(styleGuideId);
  const asset = styleGuide.assets.find(a => a.id === assetId);
  if (styleGuide.id !== styleGuideId || !asset || !styleGuide.colorLook?.references?.some(r => r.assetId === assetId)) {
    throw new Error("Choose a saved color reference from this style’s colorLook.references.");
  }
  if (!/\.(?:jpe?g|png)$/i.test(asset.name)) throw new Error("A color reference needs a JPEG or PNG still.");
  const { image } = await client.readStyleGuideAsset(styleGuideId, assetId);
  if (!image || image.data.length > Math.ceil(4 * 1024 * 1024 / 3) * 4) {
    throw new Error("The style’s color reference is missing or too large. Use a smaller JPEG or PNG.");
  }
  const bytes = Buffer.from(image.data, "base64");
  const size = imageDimensions(bytes);
  const mime = bytes[0] === 0xff ? "image/jpeg" : "image/png";
  if (!size?.width || !size.height || image.mime !== mime || size.width * size.height > 16_777_216) {
    throw new Error("Use a readable JPEG or PNG color reference up to 16 megapixels.");
  }
  return image;
}
