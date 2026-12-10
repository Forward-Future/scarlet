import type { PictureMark } from "@scarlet/shared";

const INK = "#f4f1e9";

/** The frame sent with a message, with the same unnumbered lines, boxes and points as the player. */
export async function markedFramePicture(url: string, marks: readonly PictureMark[]): Promise<Blob> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`The frame didn't load (${response.status}).`);
  const picture = await createImageBitmap(await response.blob());
  const canvas = document.createElement("canvas");
  canvas.width = picture.width;
  canvas.height = picture.height;
  const g = canvas.getContext("2d");
  if (!g) throw new Error("The frame couldn't be drawn.");
  g.drawImage(picture, 0, 0);
  picture.close();
  const { width: w, height: h } = canvas;
  const line = Math.max(1.5, Math.max(w, h) / 320);
  g.lineCap = "round";
  g.lineJoin = "round";
  g.shadowColor = "rgb(0 0 0 / 70%)";
  g.shadowBlur = line * 1.5;
  g.strokeStyle = INK;
  g.fillStyle = INK;
  g.lineWidth = line;
  for (const mark of marks) {
    const { x, y, w: bw, h: bh } = mark.box;
    if (mark.kind === "box") g.strokeRect(x * w, y * h, bw * w, bh * h);
    else if (mark.kind === "draw" && mark.points?.length) {
      g.beginPath();
      mark.points.forEach(([px, py], k) => k ? g.lineTo(px * w, py * h) : g.moveTo(px * w, py * h));
      g.stroke();
    } else if (mark.kind === "point") {
      g.beginPath();
      g.arc(x * w, y * h, line * 2.2, 0, Math.PI * 2);
      g.fill();
    }
  }
  return new Promise((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(new Error("The frame couldn't be saved.")), "image/png"));
}
