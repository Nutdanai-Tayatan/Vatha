import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const output = new URL("public/", root);
const { VATHA_SUPABASE_URL, VATHA_SUPABASE_KEY } = process.env;
const localConfig = await readFile(new URL("supabase/project.json", root), "utf8").catch(error => {
  if (error.code !== "ENOENT") throw error;
  return "{}";
});
const config = VATHA_SUPABASE_URL || VATHA_SUPABASE_KEY
  ? { url: VATHA_SUPABASE_URL, key: VATHA_SUPABASE_KEY }
  : JSON.parse(localConfig);

if ((config.url || config.key || process.env.VERCEL) &&
    (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(config.url ?? "") ||
     !/^sb_publishable_[a-zA-Z0-9_-]+$/.test(config.key ?? ""))) {
  throw new Error("Configure VATHA_SUPABASE_URL and the Supabase publishable key for call history.");
}

await mkdir(output, { recursive: true });
await mkdir(new URL("downloads/", output), { recursive: true });
await copyFile(new URL("web/downloads/vatha-android-recorder.apk", root),
  new URL("downloads/vatha-android-recorder.apk", output));
for (const name of [
  "history.html", "history.js", "mobile-audio.html", "mobile-audio.js", "mobile-sample.mp3",
  "mobile-call.html", "mobile-call.js", "mobile-call-signaling.js",
  "mobile-dial.html", "mobile-dial.js", "meeting-bot.html", "meeting-bot.js",
  "mobile-stt.js", "mobile-stt-pcm.js", "saas-ref.html", "voice-agent.css",
  "mobile-ux.html",
]) {
  await copyFile(new URL(`web/${name}`, root), new URL(name, output));
}
await copyFile(new URL("node_modules/@twilio/voice-sdk/dist/twilio.min.js", root), new URL("twilio-voice.js", output));
await copyFile(new URL("web/research.html", root), new URL("ai-model-research.html", output));
await copyFile(new URL("web/hosted-windows-tests.html", root), new URL("windows-tests.html", output));
await writeFile(new URL("history-config.json", output), JSON.stringify({ url: config.url, key: config.key }));
