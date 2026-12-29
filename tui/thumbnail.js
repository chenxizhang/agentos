// Decode and quantize away from the terminal event loop.
import { readFileSync } from 'node:fs';
import sharp from 'sharp';
import { sixelEncode, introducer, FINALIZER } from 'sixel';

sharp.cache(false);
sharp.concurrency(1);
const limits = { limitInputPixels: 16000000, failOn: 'error' };
if (process.send) {
  // Browser frames are already rendered by Chrome at the requested viewport.
  process.on('message', async ({ data, size }) => {
    const bytes = Buffer.from(data, 'base64');
    const resized = sharp(bytes, limits).resize(size.boxWidth, size.boxHeight, { fit: 'fill' }).toColourspace('srgb');
    const frame = await encode(resized, size.sixel);
    process.send({ width: size.width, height: size.height, w: size.boxWidth, h: size.boxHeight, frames: [frame], pages: 1 });
  });
} else {
  const image = await thumbnail(readFileSync(0), JSON.parse(process.argv[2]));
  process.stdout.write(JSON.stringify(image));
}

async function encode(resized, sixel) {
  if (!sixel) return { rgba: (await resized.ensureAlpha().raw().toBuffer()).toString('base64') };
  // Use libimagequant: the encoder's default dithering distorts flat UI backgrounds.
  const indexed = await resized.png({ palette: true, colours: 256, effort: 1 }).toBuffer();
  const { data, info } = await sharp(indexed).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const palette = [...new Set(new Uint32Array(data.buffer, data.byteOffset, info.width * info.height))];
  return { sixel: introducer() + sixelEncode(data, info.width, info.height, palette) + FINALIZER };
}

async function thumbnail(bytes, { boxWidth = 160, boxHeight = 160, zoom = 1, panX = 0, panY = 0, scrollY = 0, fitWidth = false, sixel = false }) {
  const meta = await sharp(bytes, limits).metadata();
  if (!['png', 'jpeg', 'gif', 'webp', 'svg'].includes(meta.format)) throw new Error('Unsupported image type');
  const width = meta.autoOrient.width;
  const height = meta.pageHeight || meta.autoOrient.height;
  const baseScale = fitWidth ? (boxWidth / width) : Math.min(boxWidth / width, boxHeight / height);
  const scale = baseScale * zoom;
  const cropW = Math.max(1, Math.min(width, Math.round(boxWidth / scale)));
  const cropH = Math.max(1, Math.min(height, Math.round(boxHeight / scale)));
  const w = Math.max(1, Math.min(boxWidth, Math.round(cropW * scale)));
  const h = Math.max(1, Math.min(boxHeight, Math.round(cropH * scale)));
  const left = Math.max(0, Math.min(width - cropW, Math.round((width - cropW) * (panX + 1) / 2)));
  const clampedScrollY = Math.min(1, Math.max(0, scrollY));
  const top = fitWidth
    ? Math.max(0, Math.min(height - cropH, Math.round((height - cropH) * clampedScrollY)))
    : Math.max(0, Math.min(height - cropH, Math.round((height - cropH) * (panY + 1) / 2)));
  const pages = meta.pages ?? 1;
  const animate = pages <= 60 && pages * width * height <= 16000000 && pages * w * h <= 3000000;
  const frames = [];
  let outputSize = 0;
  for (let page = 0; page < (animate ? pages : 1); page++) {
    const resized = sharp(bytes, { ...limits, page })
      .autoOrient().extract({ left, top, width: cropW, height: cropH })
      .resize(w, h, { fit: 'fill' }).flatten({ background: '#181818' }).toColourspace('srgb');
    const frame = await encode(resized, sixel);
    frame.delay = Math.max(100, meta.delay?.[page] || 100);
    outputSize += (frame.sixel ?? frame.rgba).length;
    if (outputSize > 18000000) {
      if (!frames.length) throw new Error('Image too complex for this viewport');
      frames.length = 1;
      break;
    }
    frames.push(frame);
  }
  return { width, height, w, h, cropW, cropH, top, frames, pages };
}
