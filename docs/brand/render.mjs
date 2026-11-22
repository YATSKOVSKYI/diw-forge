// Renders SVGs to PNG and builds a contact sheet: node render.mjs out.png a.svg b.svg ...
import sharp from 'sharp';
const [out, ...files] = process.argv.slice(2);
const S = 360, G = 24;
const tiles = await Promise.all(files.map((f) => sharp(f, { density: 144 }).resize(S, S).png().toBuffer()));
const W = files.length * (S + G) + G, H = S + 2 * G;
await sharp({ create: { width: W, height: H, channels: 4, background: '#F4F4F1' } })
  .composite(tiles.map((input, i) => ({ input, left: G + i * (S + G), top: G })))
  .png().toFile(out);
console.log('ok', out);
