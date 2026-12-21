/**
 * The glow and grain on the base layer, ported from the desktop (src/renderer/app/ambient.js): resting
 * tones over the library, the artwork's own colors on a movie page. Keep the sampling in step with it.
 */

/** Lifts a sampled color to a glow-friendly saturation and lightness, keeping its hue. */
export function ambientTone([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), delta = max - min;
  let h = 0;
  if (delta) h = max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  const l = (max + min) / 2;
  const s = delta ? delta / (1 - Math.abs(2 * l - 1)) : 0;
  const sat = Math.min(0.9, s * 1.35);
  return `hsl(${Math.round(((h * 60) + 360) % 360)} ${Math.round(sat * 100)}% ${Math.round(Math.min(0.62, Math.max(0.46, l)) * 100)}%)`;
}

/** The three glow tones for RGBA pixels of a w x h thumbnail: lower left, the most vivid color, top. */
export function ambientTones(data, w, h) {
  const regions = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
  let vivid = [0, 0, 0], vividScore = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4, px = [data[i], data[i + 1], data[i + 2]];
      const region = regions[x < w / 2 && y >= h / 2 ? 0 : y < h / 2 ? 2 : 1];
      region[0] += px[0]; region[1] += px[1]; region[2] += px[2]; region[3]++;
      const score = (Math.max(...px) - Math.min(...px)) * (Math.max(...px) > 40 ? 1 : 0.2);
      if (score > vividScore) { vividScore = score; vivid = px; }
    }
  }
  const average = ([r, g, b, n]) => [r / n, g / n, b / n];
  // The vivid accent sits in the middle blob so the artwork's signature color always shows.
  return [ambientTone(average(regions[0])), ambientTone(vivid), ambientTone(average(regions[2]))];
}

export function createAmbient(doc) {
  const glow = doc.getElementById("ambientGlow");
  const cache = new Map();
  let source = "";

  function sample(url) {
    if (cache.has(url)) return cache.get(url);
    const request = new Promise((resolve, reject) => {
      const image = doc.createElement("img");
      image.onload = () => {
        try {
          const w = 24, h = 14;
          const ctx = Object.assign(doc.createElement("canvas"), { width: w, height: h }).getContext("2d", { willReadFrequently: true });
          ctx.drawImage(image, 0, 0, w, h);
          resolve(ambientTones(ctx.getImageData(0, 0, w, h).data, w, h));
        } catch (error) { reject(error); }
      };
      image.onerror = reject;
      image.src = url;
    });
    request.catch(() => cache.delete(url));
    cache.set(url, request);
    return request;
  }

  /** Tints the glow from an artwork URL; "" returns to the resting tones. */
  function tint(url) {
    if (!glow || source === url) return;
    source = url;
    if (!url) {
      glow.classList.remove("is-artwork");
      for (const n of [1, 2, 3]) glow.style.removeProperty(`--ambient-${n}`);
      return;
    }
    sample(url).then((tones) => {
      if (source !== url) return;
      tones.forEach((tone, i) => glow.style.setProperty(`--ambient-${i + 1}`, tone));
      glow.classList.add("is-artwork");
    }).catch(() => {});
  }

  /** Fills the grain layer with a 128px tile of random black and white speckles. */
  function paintGrain() {
    const size = 128;
    const canvas = Object.assign(doc.createElement("canvas"), { width: size, height: size });
    const ctx = canvas.getContext?.("2d");
    const grain = doc.getElementById("ambientGrain");
    if (!ctx || !grain) return;
    const image = ctx.createImageData(size, size);
    for (let i = 0; i < image.data.length; i += 4) {
      image.data[i] = image.data[i + 1] = image.data[i + 2] = Math.random() < 0.5 ? 0 : 255;
      image.data[i + 3] = Math.round(Math.random() * 255);
    }
    ctx.putImageData(image, 0, 0);
    grain.style.backgroundImage = `url(${canvas.toDataURL("image/png")})`;
  }
  paintGrain();

  return { tint };
}
