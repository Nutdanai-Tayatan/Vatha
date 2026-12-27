const requestTimeout = () => AbortSignal.timeout(8_000);

export default async function mobileSttToken(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "method" });
  }

  const authorization = req.headers.authorization;
  if (!authorization?.startsWith("Bearer ")) return res.status(401).json({ error: "auth" });
  const {
    VATHA_SUPABASE_URL: url, VATHA_SUPABASE_KEY: key, VATHA_STT_TESTER_EMAIL: tester,
    VATHA_SONIOX_API_KEY: soniox,
  } = process.env;
  if (!url || !key || !tester || !soniox) return res.status(503).json({ error: "configuration" });

  const headers = { apikey: key, Authorization: authorization };
  try {
    const userResponse = await fetch(`${url}/auth/v1/user`, { headers, signal: requestTimeout() });
    if (userResponse.status === 401 || userResponse.status === 403) return res.status(401).json({ error: "auth" });
    if (!userResponse.ok) return res.status(502).json({ error: "auth_service" });
    const user = await userResponse.json();
    if (user.email?.toLowerCase() !== tester.trim().toLowerCase()) return res.status(403).json({ error: "tester" });

    const membership = await fetch(`${url}/rest/v1/vatha_members?select=workspace_id&limit=1`, {
      headers, signal: requestTimeout(),
    });
    if (!membership.ok) return res.status(502).json({ error: "auth_service" });
    if (!(await membership.json()).length) return res.status(403).json({ error: "tester" });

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
