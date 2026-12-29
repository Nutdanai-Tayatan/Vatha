import { hasTranscriptLogin } from "/mobile-stt.js";

const ui = name => document.getElementById(`bot-${name}`);
const endpoint = "/api/meeting-bot";
const errors = {
  auth: "เซสชันหมดอายุ · ลงชื่อเข้าใช้ใหม่",
  tester: "บัญชีนี้ยังไม่มีสิทธิ์ส่งบอตทดสอบ",
  meeting: "ตรวจลิงก์ Google Meet และยืนยันว่าผู้ร่วมทดสอบทราบแล้ว",
  configuration: "รอเชื่อม Recall.ai สำหรับการทดสอบ",
  recall_key: "Recall.ai ไม่รับคีย์ · ตรวจคีย์และภูมิภาคที่ตั้งไว้",
  recall_credit: "ตรวจเครดิตในบัญชี Recall.ai",
  capacity: "ระบบ Recall.ai ยังไม่พร้อมรับคำขอ · ลองอีกครั้ง",
  recall_request: "Recall.ai ปฏิเสธคำขอ · ตรวจว่าห้องเปิดรับผู้เข้าร่วมภายนอก",
};
const phases = {
  ready: "กำลังเตรียมบอต Vatha…",
  joining_call: "บอตกำลังขอเข้าห้อง Google Meet…",
  in_waiting_room: "บอตรออยู่ · ให้ผู้จัดกดอนุญาตบอตใน Google Meet",
  in_call_not_recording: "บอตเข้าห้องแล้ว · กำลังเริ่มรับเสียง…",
  recording_permission_allowed: "บอตได้รับอนุญาต · กำลังเริ่มบันทึก…",
  recording_permission_denied: "บอตยังไม่ได้รับอนุญาตให้บันทึกเสียง",
  in_call_recording: "บอตอยู่ในห้องและกำลังบันทึกเสียง",
  recording_done: "กำลังเตรียมไฟล์เสียง…",
  call_ended: "บอตออกจากห้องแล้ว · กำลังเตรียมไฟล์เสียง…",
  media_expired: "ไฟล์เสียงทดสอบหมดอายุแล้ว",
};
let enabled = false;
let signInAgain = false;
let sending = false;
let leaving = false;
let timer;
let bot;

const showStatus = message => { ui("status").textContent = message; };

function controls() {
  const signedIn = hasTranscriptLogin() && !signInAgain;
  const active = Boolean(bot && !bot.finished);
  const canStart = enabled && signedIn && !active && !sending;
  ui("login").hidden = !enabled || signedIn;
  ui("url").disabled = !canStart;
  ui("confirm").disabled = !canStart;
  ui("send").disabled = !canStart;
  ui("leave").hidden = !active;
  ui("leave").disabled = !signedIn || leaving;
}

async function request({ id, body } = {}) {
  if (!hasTranscriptLogin()) { signInAgain = true; throw new Error(errors.auth); }
  const { access_token } = JSON.parse(sessionStorage.getItem("vatha.history.session"));
  const url = id ? `${endpoint}?id=${encodeURIComponent(id)}` : endpoint;
  const response = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${access_token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25_000),
  });
  const result = await response.json();
  if (response.status === 401) signInAgain = true;
  if (response.ok || result.error === "active") return result;
  throw new Error(errors[result.error] || "อ่านสถานะบอตไม่สำเร็จ · ลองใหม่อีกครั้ง");
}

function poll() {
  clearTimeout(timer);
  if (bot && !bot.finished && !signInAgain) timer = setTimeout(sync, 4_000);
}

function showBot(value) {
  bot = value;
  if (!bot) showStatus("พร้อมทดสอบ · วางลิงก์ Google Meet");
  else if (bot.audioUrl) {
    if (ui("audio").src !== bot.audioUrl) ui("audio").src = bot.audioUrl;
    ui("recording").hidden = false;
    showStatus("ไฟล์เสียงพร้อม · เปิดฟังเพื่อเช็กเสียงจากห้องประชุม");
  } else if (bot.status === "fatal") {
    showStatus(bot.detail?.includes("waiting_room") ? "บอตรออนุญาตเกินเวลา · ให้ผู้จัดรับบอตแล้วทดสอบใหม่" :
      "บอตเข้าห้องหรือรับเสียงไม่สำเร็จ · ตรวจการอนุญาตให้เข้าห้อง Google Meet");
  } else if (bot.finished && bot.status !== "media_expired") {
    showStatus(bot.recorded ? "จบรอบแล้ว · ยังไม่พบไฟล์เสียงของรอบนี้" : "จบรอบก่อนเริ่มบันทึกเสียง");
  } else showStatus(phases[bot.status] || "กำลังตรวจสถานะบอต…");
  controls();
  poll();
}

async function sync() {
  try {
    const { bot: current } = await request({ id: bot?.id });
    showBot(current);
  } catch (error) {
    showStatus(error.message);
    controls();
    poll();
  }
}

ui("form").addEventListener("submit", async event => {
  event.preventDefault();
  if (ui("send").disabled) return;
  sending = true;
  ui("recording").hidden = true;
  ui("audio").removeAttribute("src");
  ui("audio").load();
  showStatus("กำลังส่งบอตเข้าห้อง…");
  controls();
  try {
    const result = await request({ body: { action: "join", url: ui("url").value, confirmed: ui("confirm").checked } });
    showBot(result.bot);
    ui("confirm").checked = false;
  } catch (error) {
    showStatus(error.message);
  } finally {
    sending = false;
    controls();
  }
});

ui("leave").addEventListener("click", async () => {
  if (ui("leave").disabled || !bot || bot.finished) return;
  leaving = true;
  controls();
  try {
    await request({ body: { action: "leave", id: bot.id } });
    showStatus("ส่งคำขอให้บอตออกจากห้องแล้ว…");
  } catch (error) {
    showStatus(error.message);
  } finally {
    leaving = false;
    controls();
    poll();
  }
});

fetch(`${endpoint}?config=1`, { signal: AbortSignal.timeout(8_000) }).then(async response => {
  if (!response.ok) throw new Error();
  ({ enabled } = await response.json());
  controls();
  if (!enabled) { showStatus(errors.configuration); return; }
  if (!hasTranscriptLogin()) { showStatus("ลงชื่อเข้าใช้ก่อนส่งบอต"); return; }
  sending = true;
  controls();
  await sync();
  sending = false;
  controls();
}).catch(() => showStatus("ตรวจความพร้อมระบบบอตไม่สำเร็จ · โหลดหน้าใหม่"));
