import twilio from "twilio";
import { mobileTester } from "../lib/mobile-tester.mjs";
import { callSeconds, identity, mobileVoiceConfig, thaiMobile } from "../lib/mobile-voice.mjs";

export default async function mobileVoiceToken(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const config = mobileVoiceConfig();
  const enabled = Boolean(config && process.env.VATHA_SONIOX_API_KEY && process.env.VATHA_STT_TESTER_EMAIL);
  if (req.method === "GET") return res.status(200).json({ enabled });
  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "method" });
  }

  const { user, status, error } = await mobileTester(req.headers.authorization);
  if (!user) return res.status(status).json({ error });
  if (!enabled) return res.status(503).json({ error: "configuration" });

  let to;
  try {
    to = thaiMobile(req.body?.to);
  } catch {
    return res.status(400).json({ error: "number" });
  }
  if (!to) return res.status(400).json({ error: "number" });
  if (to !== config.to) return res.status(403).json({ error: "destination" });

  const { AccessToken } = twilio.jwt;
  const token = new AccessToken(config.accountSid, config.apiKey, config.apiSecret, { identity, ttl: 120 });
  token.addGrant(new AccessToken.VoiceGrant({ outgoingApplicationSid: config.appSid }));
  return res.status(200).json({ token: token.toJwt(), to, callSeconds });
}
