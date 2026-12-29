export const identity = "vatha-mobile-pilot";
export const callSeconds = 60;

export function thaiMobile(value) {
  if (typeof value !== "string") return null;
  const phone = value.replace(/[\s-]/g, "");
  if (/^0[689]\d{8}$/.test(phone)) return `+66${phone.slice(1)}`;
  return /^\+66[689]\d{8}$/.test(phone) ? phone : null;
}

export function mobileVoiceConfig() {
  const {
    VATHA_TWILIO_ACCOUNT_SID: accountSid, VATHA_TWILIO_AUTH_TOKEN: authToken,
    VATHA_TWILIO_API_KEY: apiKey, VATHA_TWILIO_API_SECRET: apiSecret,
    VATHA_TWILIO_APP_SID: appSid, VATHA_TWILIO_FROM: from, VATHA_PSTN_TEST_NUMBER: testNumber,
    VATHA_TWILIO_WEBHOOK_URL: webhook = "https://vatha.vercel.app/api/mobile-outbound",
  } = process.env;
  const to = thaiMobile(testNumber);
  if (!/^AC[0-9a-f]{32}$/i.test(accountSid ?? "") || !authToken ||
      !/^SK[0-9a-f]{32}$/i.test(apiKey ?? "") || !apiSecret ||
      !/^AP[0-9a-f]{32}$/i.test(appSid ?? "") || !/^\+[1-9]\d{6,14}$/.test(from ?? "") || !to) return null;
  return { accountSid, authToken, apiKey, apiSecret, appSid, from, to, webhook };
}
