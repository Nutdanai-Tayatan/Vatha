import { readFileSync } from "node:fs";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants.js";

const hosted = JSON.parse(readFileSync(new URL("./vercel.json", import.meta.url), "utf8"));
const hostedDemoApis = ["meeting-bot", "mobile-stt-token", "mobile-voice-token"];

export default function config(phase) {
  const options = { agentRules: false, experimental: { agentUpgrade: false } };
  if (phase !== PHASE_DEVELOPMENT_SERVER) return { ...options, output: "export" };

  return {
    ...options,
    devIndicators: false,
    async rewrites() {
      return [
        ...hosted.rewrites.filter(({ source }) => source !== "/research"),
        ...hostedDemoApis.map(name => ({
          source: `/api/${name}`,
          destination: `https://vatha.vercel.app/api/${name}`,
        })),
      ];
    },
  };
}
