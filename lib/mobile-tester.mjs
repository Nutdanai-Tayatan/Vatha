export const requestTimeout = () => AbortSignal.timeout(8_000);

export async function mobileTester(authorization) {
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) {
    return { status: 401, error: "auth" };
  }
  const { VATHA_SUPABASE_URL: url, VATHA_SUPABASE_KEY: key, VATHA_STT_TESTER_EMAIL: tester } = process.env;
  if (!url || !key || !tester) return { status: 503, error: "configuration" };

  const headers = { apikey: key, Authorization: authorization };
  try {
    const response = await fetch(`${url}/auth/v1/user`, { headers, signal: requestTimeout() });
    if (response.status === 401 || response.status === 403) return { status: 401, error: "auth" };
    if (!response.ok) return { status: 502, error: "auth_service" };
    const user = await response.json();
    if (user.email?.toLowerCase() !== tester.trim().toLowerCase()) return { status: 403, error: "tester" };

    const membership = await fetch(`${url}/rest/v1/vatha_members?select=workspace_id&limit=1`, {
      headers, signal: requestTimeout(),
    });
    if (!membership.ok) return { status: 502, error: "auth_service" };
    if (!(await membership.json()).length) return { status: 403, error: "tester" };
    return { user };
  } catch {
    return { status: 502, error: "auth_service" };
  }
}
