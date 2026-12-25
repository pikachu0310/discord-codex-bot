// Turns transcript.json into docs/images/demo.<lang>.gif.
// Needs Playwright with Chromium, ffmpeg, gifsicle and Noto CJK fonts.
//   node scripts/demo/render.cjs [ja|en]
const { execFileSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { chromium } = require("playwright");

const FPS = 10;

async function render(browser, lang) {
  const page = await browser.newPage({
    viewport: { width: 1000, height: 600 },
    deviceScaleFactor: 2,
  });
  await page.goto(`file://${join(__dirname, "player.html")}`);
  const transcript = JSON.parse(
    readFileSync(join(__dirname, "transcript.json"), "utf8"),
  );
  const seconds = await page.evaluate(
    ([data, l]) => globalThis.load(data, l),
    [transcript, lang],
  );
  const frames = mkdtempSync(join(tmpdir(), "demo-frames-"));
  try {
    // Open on the finished thread: it is what viewers with GIF animation
    // turned off, and link previews, will see.
    const poster = FPS;
    const count = poster + Math.round(seconds * FPS);
    for (let i = 0; i < count; i++) {
      const t = i < poster ? seconds : (i - poster) / FPS;
      await page.evaluate((time) => globalThis.seek(time), t);
      await page.screenshot({
        path: join(frames, `${String(i).padStart(4, "0")}.png`),
      });
    }
    const gif = join(__dirname, `../../docs/images/demo.${lang}.gif`);
    execFileSync("ffmpeg", [
      "-y",
      "-loglevel",
      "error",
      "-framerate",
      String(FPS),
      "-i",
      join(frames, "%04d.png"),
      "-vf",
      "split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=none",
      gif,
    ]);
    execFileSync("gifsicle", ["-b", "-O3", gif]);
    console.log(`${lang}: ${(count / FPS).toFixed(1)}s`);
  } finally {
    rmSync(frames, { recursive: true });
    await page.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  const langs = process.argv[2] ? [process.argv[2]] : ["ja", "en"];
  await Promise.all(langs.map((lang) => render(browser, lang)));
  await browser.close();
})();
