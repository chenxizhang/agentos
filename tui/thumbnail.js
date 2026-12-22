// Run in a short-lived process so decoding cannot stall the terminal.
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';

const input = readFileSync(0);
let image;
if (input.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
  const pixels = input.readUInt32BE(16) * input.readUInt32BE(20);
  if (!pixels || pixels > 16000000 || input[28] !== 0) throw new Error('Unsupported PNG size or interlacing');
  image = PNG.sync.read(input);
} else {
  image = jpeg.decode(input, { maxResolutionInMP: 16, maxMemoryUsageInMB: 192, useTArray: true });
}
const { width, height, data } = image;
const scale = Math.min(160 / width, 160 / height, 1);
const w = Math.max(1, Math.round(width * scale));
const h = Math.max(1, Math.round(height * scale));
const pixels = Buffer.alloc(w * h * 3);
for (let y = 0; y < h; y++) {
  for (let x = 0; x < w; x++) {
    const i = 4 * (Math.floor((y + 0.5) * height / h) * width + Math.floor((x + 0.5) * width / w));
    const alpha = data[i + 3] / 255;
    for (let k = 0; k < 3; k++) pixels[(y * w + x) * 3 + k] = Math.round(data[i + k] * alpha + 24 * (1 - alpha));
  }
}
process.stdout.write(JSON.stringify({ width, height, w, h, rgb: pixels.toString('base64') }));
