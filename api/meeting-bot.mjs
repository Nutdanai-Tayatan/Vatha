import { mobileTester, requestTimeout } from "../lib/mobile-tester.mjs";

const regions = new Set(["us-west-2", "us-east-1", "eu-central-1", "ap-northeast-1"]);
const ownerField = "vatha_meet_pilot_owner";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const terminal = new Set(["done", "fatal", "media_expired", "analysis_done", "analysis_failed"]);

function meetUrl(value) {
  if (typeof value !== "string" || value.length > 500) return null;
  try {
    const url = new URL(value.trim());
    if (url.origin !== "https://meet.google.com" || url.username || url.password ||
        !/^\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/.test(url.pathname)) return null;
    return `${url.origin}${url.pathname.replace(/\/$/, "")}`;
  } catch {
    return null;
  }
}

function botState(bot) {
  const changes = bot.status_changes ?? [];
  const last = changes.at(-1);
  const status = last?.code ?? "ready";
  return { id: bot.id, status, detail: last?.sub_code ?? null, finished: terminal.has(status),
    recorded: changes.some(change => change.code === "in_call_recording") };
}

async function describeBot(recall, bot) {
  const state = botState(bot);
  const recordingId = bot.recordings?.at(-1)?.id;
  if (!uuid.test(recordingId ?? "") || !state.finished || state.status === "media_expired") return state;
  const media = await recall(`audio_mixed/?recording_id=${recordingId}`);
  const audioUrl = media.results?.find(item => item.data?.download_url?.startsWith("https://"))?.data.download_url;
  return { ...state, audioUrl: audioUrl ?? null };
}

export default async function meetingBot(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const key = process.env.VATHA_RECALL_API_KEY?.trim();
  const region = process.env.VATHA_RECALL_REGION?.trim() || "us-west-2";
  const enabled = Boolean(key && regions.has(region));
  if (req.method === "GET" && req.query?.config === "1") return res.status(200).json({ enabled });
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "method" });
  }
  const { user, status, error } = await mobileTester(req.headers.authorization);
  if (!user) return res.status(status).json({ error });
  if (!enabled) return res.status(503).json({ error: "configuration" });

  async function recall(path, { method = "GET", body } = {}) {
    const response = await fetch(`https://${region}.recall.ai/api/v1/${path}`, {
      method,
      headers: { Authorization: `Token ${key}`, Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: requestTimeout(),
    });
    if (!response.ok) throw Object.assign(new Error("Recall.ai request failed"), { status: response.status });
    return response.status === 204 || path.endsWith("/leave_call/") ? null : response.json();
  }

  const owned = bot => bot?.metadata?.[ownerField] === user.id;
  async function ownedBots() {
    const query = new URLSearchParams({ [`metadata__${ownerField}`]: user.id });
    const page = await recall(`bot/?${query}`);
    return (page.results ?? []).filter(owned);
  }

  try {
    let body;
    if (req.method === "POST") {
      try { body = req.body; } catch { return res.status(400).json({ error: "input" }); }
      if (body?.action !== "join" && body?.action !== "leave") return res.status(400).json({ error: "input" });
    }

    if (body?.action === "join") {
      const url = meetUrl(body.url);
      if (!url || body.confirmed !== true) return res.status(400).json({ error: "meeting" });
      const active = (await ownedBots()).find(bot => !botState(bot).finished);
      if (active) return res.status(409).json({ error: "active", bot: botState(active) });
      const bot = await recall("bot/", { method: "POST", body: {
        meeting_url: url,
        bot_name: "Vatha · บันทึกเสียงทดสอบ",
        metadata: { [ownerField]: user.id },
        recording_config: {
          audio_mixed_mp3: {}, video_mixed_mp4: null, participant_events: null, meeting_metadata: null,
          retention: { type: "timed", hours: 24 },
        },
        automatic_leave: { waiting_room_timeout: 120, noone_joined_timeout: 60,
          in_call_not_recording_timeout: 60, in_call_recording_timeout: 180 },
      } });
      return res.status(201).json({ bot: botState(bot) });
    }

    const id = body?.id ?? req.query?.id;
    if (req.method === "GET" && id === undefined) {
      const bots = await ownedBots();
      const bot = bots.find(item => !botState(item).finished) ?? bots[0];
      return res.status(200).json({ bot: bot ? await describeBot(recall, bot) : null });
    }
    if (typeof id !== "string" || !uuid.test(id)) return res.status(400).json({ error: "input" });
    const bot = await recall(`bot/${id}/`);
    if (!owned(bot)) return res.status(404).json({ error: "missing" });
    if (body?.action === "leave") {
      if (!botState(bot).finished) await recall(`bot/${id}/leave_call/`, { method: "POST" });
      return res.status(202).json({ ok: true });
    }
    return res.status(200).json({ bot: await describeBot(recall, bot) });
  } catch (failure) {
    const upstream = failure.status;
    if (upstream === 404) return res.status(404).json({ error: "missing" });
    if (upstream === 401 || upstream === 403) return res.status(502).json({ error: "recall_key" });
    if (upstream === 402) return res.status(502).json({ error: "recall_credit" });
    if (upstream === 429 || upstream === 507) return res.status(503).json({ error: "capacity" });
    if (upstream === 400 || upstream === 409) return res.status(502).json({ error: "recall_request" });
    return res.status(502).json({ error: "recall_service" });
  }
}
