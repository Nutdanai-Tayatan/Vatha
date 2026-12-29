import { mobileTester, requestTimeout } from "../lib/mobile-tester.mjs";

export default async function mobileSttToken(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "method" });
  }

  const { user, status, error } = await mobileTester(req.headers.authorization);
  if (!user) return res.status(status).json({ error });
  const soniox = process.env.VATHA_SONIOX_API_KEY;
  if (!soniox) return res.status(503).json({ error: "configuration" });

  try {
    const keys = await Promise.all(["mic", "sample"].map(async track => {
      const response = await fetch("https://api.soniox.com/v1/auth/temporary-api-key", {
        method: "POST",
        headers: { Authorization: `Bearer ${soniox}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          usage_type: "transcribe_websocket",
          expires_in_seconds: 30,
          single_use: true,
          max_session_duration_seconds: 75,
          client_reference_id: `vatha-mobile:${user.id}:${track}`,
        }),
        signal: requestTimeout(),
      });
      if (!response.ok) throw new Error("Could not issue a temporary Soniox key");
      const { api_key: temporaryKey } = await response.json();
      if (!temporaryKey) throw new Error("Missing temporary key");
      return temporaryKey;
    }));
    return res.status(200).json({ keys });
  } catch {
    return res.status(502).json({ error: "provider" });
  }
}
