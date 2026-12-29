import twilio from "twilio";
import { callSeconds, identity, mobileVoiceConfig } from "../lib/mobile-voice.mjs";

export default function mobileOutbound(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).end();
  }
  const signature = req.headers["x-twilio-signature"];
  if (typeof signature !== "string" || !signature) return res.status(403).end();
  const config = mobileVoiceConfig();
  if (!config) return res.status(503).end();
  const payload = req.body;
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      !twilio.validateRequest(config.authToken, signature, config.webhook, payload) ||
      payload.AccountSid !== config.accountSid || payload.From !== `client:${identity}` || payload.To !== config.to) {
    return res.status(403).end();
  }

  const voice = new twilio.twiml.VoiceResponse();
  voice.dial({ callerId: config.from, answerOnBridge: true, timeout: 25, timeLimit: callSeconds }).number(config.to);
  voice.hangup();
  res.setHeader("Content-Type", "text/xml; charset=utf-8");
  return res.status(200).send(voice.toString());
}
