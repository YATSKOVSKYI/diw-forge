// Preview of the icon at real UI sizes on light and dark backgrounds.
import sharp from 'sharp';
const sizes = [256, 128, 64, 32, 16];
const W = 620, ROW = 290;
const comps = [];
for (const row of [0, 1]) {
  let x = 20;
  for (const s of sizes) {
    const src = s <= 32 ? 'brand/diw-forge-icon-small.svg' : 'brand/diw-forge-icon.svg';
    const input = await sharp(src, { density: 300 }).resize(s, s).png().toBuffer();
    comps.push({ input, left: x, top: row * ROW + 17 + (256 - s) / 2 });
    x += s + 22;
  }
}
await sharp({ create: { width: W, height: 2 * ROW, channels: 4, background: '#FFFFFF' } })
  .composite([{ input: { create: { width: W, height: ROW, channels: 4, background: '#202124' } }, left: 0, top: ROW }, ...comps])
  .png().toFile('brand/sizes.png');
console.log('ok');
