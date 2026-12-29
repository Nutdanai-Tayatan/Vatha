import { hasTranscriptLogin, startTranscription, transcriptAccessToken } from "/mobile-stt.js";

const ui = id => document.getElementById(`dial-${id}`);
const endpoint = "/api/mobile-voice-token";
const AudioContextType = window.AudioContext || window.webkitAudioContext;
const tokenErrors = {
  auth: "เซสชันหมดอายุ · ลงชื่อเข้าใช้อีกครั้ง",
  tester: "บัญชีนี้ยังไม่มีสิทธิ์โทรทดสอบ",
  number: "กรอกเบอร์มือถือไทย 10 หลัก หรือใช้ +66",
  destination: "เบอร์นี้ยังไม่ได้ตั้งเป็นเบอร์ปลายทางทดสอบ",
  configuration: "ระบบโทรศัพท์ยังไม่ได้เชื่อมบัญชี Twilio",
};
let available = false;
let signInAgain = false;
let active;

const status = message => { ui("status").textContent = message; };
const transcriptStatus = message => { ui("transcript-status").textContent = message; };

function updateControls() {
  const busy = Boolean(active);
  const needsLogin = signInAgain || !hasTranscriptLogin();
  ui("login").hidden = !needsLogin;
  ui("start").hidden = busy;
  ui("start").disabled = !available || needsLogin;
  ui("end").hidden = !busy;
  ui("end").disabled = Boolean(active?.ending);
  ui("number").disabled = busy || !available;
  ui("model").disabled = busy;
}

function showTrack(index, { final, draft, error = "" }) {
  const side = index === 0 ? "local" : "remote";
  ui(`${side}-final`).textContent = final;
  ui(`${side}-draft`).textContent = draft;
  ui(`${side}-error`).textContent = error;
}

async function requestCall(number, signal) {
  const response = await fetch(endpoint, {
    method: "POST", signal,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${transcriptAccessToken()}` },
    body: JSON.stringify({ to: number }),
  });
  const result = await response.json();
  if (response.ok) return result;
  if (response.status === 401) signInAgain = true;
  throw new Error(tokenErrors[result.error] || "เชื่อมระบบโทรศัพท์ไม่สำเร็จ · ลองอีกครั้ง");
}

async function finish(run, message) {
  if (active !== run || run.ending) return;
  run.ending = true;
  clearTimeout(run.deadline);
  updateControls();
  status(message);
  run.device?.destroy();
  if (run.transcription) {
    transcriptStatus("กำลังสรุปข้อความช่วงท้าย…");
    const transcription = await run.transcription;
    if (transcription) {
      const results = await transcription.finish().catch(() => [false]);
      transcriptStatus(results.every(Boolean) ? "จบการถอดเสียง" : "บทถอดเสียงอาจขาดบางช่วง");
    } else transcriptStatus(run.transcriptionError);
  }
  run.abort.abort();
  run.context?.close().catch(() => {});
  active = null;
  updateControls();
}

function startLiveText(run) {
  transcriptStatus("กำลังเริ่มถอดเสียงทั้งสองฝั่ง…");
  run.transcription = (async () => {
    const { context, call } = run;
    const sources = [call.getLocalStream(), call.getRemoteStream()];
    if (sources.some(stream => !stream?.getAudioTracks().length)) {
      throw new Error("ยังรับแทร็กเสียงจากสายได้ไม่ครบทั้งสองฝั่ง");
    }
    const silence = context.createGain();
    silence.gain.value = 0;
    silence.connect(context.destination);
    const transcription = await startTranscription({
      context, silence, sources: sources.map(stream => context.createMediaStreamSource(stream)),
      model: run.model, languages: ["th", "th"], signal: run.abort.signal,
      onUpdate(index, result) { if (active === run) showTrack(index, result); },
    });
    if (!run.ending) transcriptStatus("กำลังถอดเสียงสดทั้งสองฝั่ง");
    return transcription;
  })().catch(error => {
    run.transcriptionError = error.message || "เริ่มถอดเสียงไม่สำเร็จ";
    if (!run.ending) transcriptStatus(run.transcriptionError);
    return null;
  });
}

function watchCall(run, call, callSeconds) {
  run.call = call;
  const answered = () => {
    if (run.ending || run.answered) return;
    run.answered = true;
    clearTimeout(run.deadline);
    status(`คู่สายรับแล้ว · คุยได้ ${callSeconds} วินาที`);
    startLiveText(run);
  };
  call.on("accept", answered);
  call.on("ringing", () => { if (!run.ending && !run.answered) status("กำลังรอปลายทางรับสาย…"); });
  call.on("reconnecting", () => { if (!run.ending) status("กำลังเชื่อมสายอีกครั้ง…"); });
  call.on("reconnected", () => { if (!run.ending) status("เชื่อมสายอีกครั้งแล้ว"); });
  call.on("disconnect", () => finish(run, run.answered ? "จบสายแล้ว" : "ปลายทางยังไม่ได้รับสาย หรือโทรออกไม่สำเร็จ"));
  call.on("cancel", () => finish(run, "ปลายทางยังไม่ได้รับสาย"));
  call.on("reject", () => finish(run, "ปลายทางปฏิเสธสาย"));
  call.on("error", error => finish(run, callError(error)));
  if (call.status() === "open") answered();
  if (call.status() === "closed") finish(run, "โทรออกไม่สำเร็จ · ลองอีกครั้ง");
}

function callError(error) {
  if (error.code === 31208 || error.name === "NotAllowedError") return "เปิดไมโครโฟนไม่ได้ · อนุญาตไมค์แล้วลองใหม่";
  return `เชื่อมสายไม่สำเร็จ · ลองอีกครั้ง${Number.isInteger(error.code) ? ` (${error.code})` : ""}`;
}

ui("form").addEventListener("submit", async event => {
  event.preventDefault();
  if (active || !available || signInAgain || !hasTranscriptLogin()) return;
  const run = { model: ui("model").value, abort: new AbortController() };
  active = run;
  updateControls();
  showTrack(0, { final: "", draft: "" });
  showTrack(1, { final: "", draft: "" });
  transcriptStatus("");
  status("กำลังเตรียมโทรออก…");

  try {
    run.context = new AudioContextType();
    run.context.resume().catch(() => {});
    run.deadline = setTimeout(() => finish(run, "เชื่อมสายไม่ทัน · ลองโทรอีกครั้ง"), 50_000);
    const { token, to, callSeconds } = await requestCall(ui("number").value, run.abort.signal);
    if (active !== run || run.ending) return;
    run.device = new window.Twilio.Device(token);
    run.device.on("error", error => finish(run, callError(error)));
    status("กำลังโทรออก…");
    const call = await run.device.connect({ params: { To: to } });
    if (active !== run || run.ending) { call.disconnect(); return; }
    watchCall(run, call, callSeconds);
  } catch (error) {
    finish(run, run.device ? callError(error) : error.message);
  }
});

ui("end").addEventListener("click", () => { if (active) finish(active, "จบสายแล้ว"); });
window.addEventListener("pagehide", () => {
  if (!active) return;
  active.ending = true;
  clearTimeout(active.deadline);
  active.abort.abort();
  active.device?.destroy();
  active.context?.close().catch(() => {});
  active = null;
  updateControls();
  status("จบสายแล้ว");
});

updateControls();
fetch(endpoint, { signal: AbortSignal.timeout(8_000) }).then(async response => {
  if (!response.ok) throw new Error();
  const { enabled } = await response.json();
  if (!enabled) { status(tokenErrors.configuration); return; }
  if (!window.Twilio?.Device || !AudioContextType || !navigator.mediaDevices?.getUserMedia) {
    status("เบราว์เซอร์นี้ยังไม่พร้อมสำหรับโทรออก · เปิดด้วย Chrome หรือ Safari รุ่นล่าสุด");
    return;
  }
  available = true;
  updateControls();
  status(hasTranscriptLogin() ? "พร้อมโทรออก" : "ลงชื่อเข้าใช้ก่อนโทร");
}).catch(() => status("ตรวจความพร้อมระบบโทรศัพท์ไม่สำเร็จ · โหลดหน้าอีกครั้ง"));
