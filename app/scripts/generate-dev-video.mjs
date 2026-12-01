import { mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const directory = new URL("../fixtures/", import.meta.url);
const output = fileURLToPath(new URL("development-60s.mp4", directory));
mkdirSync(directory, { recursive: true });

// Synthetic motion and a quiet tone: no downloads or copyrighted source media.
const result = spawnSync("ffmpeg", [
  "-hide_banner", "-loglevel", "error", "-y",
  "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30",
  "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
  "-t", "60",
  "-c:v", "libx264", "-preset", "medium", "-crf", "32",
  "-pix_fmt", "yuv420p", "-g", "60",
  "-c:a", "aac", "-b:a", "64k", "-af", "volume=0.25",
  "-movflags", "+faststart", output,
], { stdio: "inherit" });

if (result.error) {
  console.error(`Could not run ffmpeg: ${result.error.message}. Install ffmpeg to regenerate the fixture.`);
}
if (result.error || result.status !== 0) process.exit(1);
console.log(`Created 60-second development video: ${output}`);
