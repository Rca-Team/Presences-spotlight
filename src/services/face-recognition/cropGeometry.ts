/**
 * Face-crop geometry helpers.
 *
 * Live recognition used to stretch every padded crop into a 224×224 square.
 * That warps embeddings relative to enrollment captures, which keep the
 * original aspect ratio. Scale the long side and keep proportions instead.
 */

export interface FaceBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PixelRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

export function paddedFaceCrop(
  box: FaceBox,
  videoWidth: number,
  videoHeight: number,
  pad = 0.28,
): PixelRect | null {
  if (!videoWidth || !videoHeight || box.width <= 0 || box.height <= 0) return null;

  const sx = Math.max(0, box.x - box.width * pad);
  const sy = Math.max(0, box.y - box.height * pad);
  const sw = Math.min(videoWidth - sx, box.width * (1 + pad * 2));
  const sh = Math.min(videoHeight - sy, box.height * (1 + pad * 2));
  if (sw < 40 || sh < 40) return null;
  return { sx, sy, sw, sh };
}

/** Fit a crop into maxSide while preserving aspect ratio. Never upscales. */
export function fitCropSize(
  width: number,
  height: number,
  maxSide = 224,
): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (!(longest > 0)) return { width: 1, height: 1 };
  const scale = Math.min(1, maxSide / longest);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}
