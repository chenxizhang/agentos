// Decode and quantize away from the terminal event loop. Only stdin supplies image data.
import { readFileSync } from 'node:fs';
import sharp from 'sharp';
import { sixelEncode, introducer, FINALIZER } from 'sixel';

sharp.cache(false);
sharp.concurrency(1);
const bytes = readFileSync(0);
const { boxWidth = 160, boxHeight = 160, zoom = 1, panX = 0, panY = 0, sixel = false } = JSON.parse(process.argv[2]);
const limits = { limitInputPixels: 16000000, failOn: 'error' };
const meta = await sharp(bytes, limits).metadata();
if (!['png', 'jpeg', 'gif', 'webp', 'svg'].includes(meta.format)) throw new Error('Unsupported image type');
const width = meta.autoOrient.width;
const height = meta.pageHeight || meta.autoOrient.height;
const scale = Math.min(boxWidth / width, boxHeight / height) * zoom;
const cropW = Math.max(1, Math.min(width, Math.round(boxWidth / scale)));
const cropH = Math.max(1, Math.min(height, Math.round(boxHeight / scale)));
const w = Math.max(1, Math.min(boxWidth, Math.round(cropW * scale)));
const h = Math.max(1, Math.min(boxHeight, Math.round(cropH * scale)));
const left = Math.round((width - cropW) * (panX + 1) / 2);
const top = Math.round((height - cropH) * (panY + 1) / 2);
const pages = meta.pages ?? 1;
const animate = pages <= 60 && pages * width * height <= 16000000 && pages * w * h <= 3000000;
const frames = [];
let outputSize = 0;
for (let page = 0; page < (animate ? pages : 1); page++) {
  const resized = sharp(bytes, { ...limits, page })
    .autoOrient().extract({ left, top, width: cropW, height: cropH })
    .resize(w, h, { fit: 'fill' }).flatten({ background: '#181818' }).toColourspace('srgb');
  const frame = { delay: Math.max(100, meta.delay?.[page] || 100) };
  if (sixel) {
    // Use libimagequant: the encoder's default dithering distorts flat UI backgrounds.
    const indexed = await resized.png({ palette: true, colours: 256, effort: 1 }).toBuffer();
    const pixels = await sharp(indexed).ensureAlpha().raw().toBuffer();
    const palette = [...new Set(new Uint32Array(pixels.buffer, pixels.byteOffset, w * h))];
    frame.sixel = introducer() + sixelEncode(pixels, w, h, palette) + FINALIZER;
    outputSize += frame.sixel.length;
  } else {
    frame.rgba = (await resized.ensureAlpha().raw().toBuffer()).toString('base64');
    outputSize += frame.rgba.length;
  }
  if (outputSize > 18000000) {
    if (!frames.length) throw new Error('Image too complex for this viewport');
    frames.length = 1;
    break;
  }
  frames.push(frame);
}
process.stdout.write(JSON.stringify({ width, height, w, h, frames, pages }));
