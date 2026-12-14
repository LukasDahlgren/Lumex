/** Run with node scripts/plot-vectors.mjs <unpacked wink-embeddings-sg-100d@1.1.0 directory> */
import fs from "node:fs";
import path from "node:path";
const file = name => fs.readFileSync(path.join(process.argv[2], name), "utf8");
const { words, vectors } = JSON.parse(file("wink-embeddings-sg-100d.json"));
const vocabulary = words.filter(w => /^[a-z]{3,}$/.test(w)).slice(0, 50000);
// Mean-center unit vectors so common English prose doesn't dominate cosine similarity.
const mean = new Float64Array(100);
for (const w of vocabulary) {
  const v = vectors[w];
  for (let i = 0; i < 100; i++) mean[i] += v[i] / v[100] / vocabulary.length;
}
const bytes = Buffer.alloc(vocabulary.length * 50);
for (const [index, word] of vocabulary.entries()) {
  const v = vectors[word];
  const centered = mean.map((m, i) => v[i] / v[100] - m);
  const scale = 23 / Math.hypot(...centered);
  centered.forEach((value, i) => {
    const q = Math.max(-7, Math.min(7, Math.round(value * scale)));
    bytes[index * 50 + (i >> 1)] |= (q + 7) << ((i % 2) * 4);
  });
}
fs.writeFileSync(new URL("../src/main/plot-vectors.json", import.meta.url), JSON.stringify({
  source: "wink-embeddings-sg-100d@1.1.0", license: file("LICENSE"), credits: file("ACKNOWLEDGEMENT.md"),
  words: vocabulary.join(" "), data: bytes.toString("base64"),
}) + "\n");
