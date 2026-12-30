"use strict";

const ui = id => document.getElementById(id);
const storageKey = "vatha.history.session";
const note = ui("history-status");
const timeFormat = new Intl.DateTimeFormat("th-TH", { dateStyle: "medium", timeStyle: "short" });
let login = JSON.parse(sessionStorage.getItem(storageKey) || "null");
let config;
let busy = false;
const mobilePage = new URLSearchParams(location.search).get("from");
const returnPath = ["mobile-audio", "mobile-call", "mobile-dial", "meeting-bot"].includes(mobilePage) ? `/${mobilePage}` : null;

async function request(path, { method = "GET", body, authenticated = true } = {}) {
  const headers = { apikey: config.key, "Content-Type": "application/json" };
  if (authenticated) headers.Authorization = "Bearer " + login.access_token;
  const result = await fetch(config.url + path, { method, headers, body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000) });
  if (!result.ok) {
    const error = new Error("Supabase HTTP " + result.status);
    error.status = result.status;
    throw error;
  }
  return result.status === 204 ? null : result.json();
}

function remember(session) {
  login = session && { access_token: session.access_token, refresh_token: session.refresh_token,
    expires_at: session.expires_at || Date.now() / 1000 + session.expires_in };
  if (login) sessionStorage.setItem(storageKey, JSON.stringify(login));
  else sessionStorage.removeItem(storageKey);
  ui("login").hidden = Boolean(login);
  ui("history-actions").hidden = !login;
}

let refreshing;
async function refreshSession() {
  if (login.expires_at > Date.now() / 1000 + 60) return;
  if (!refreshing) {
    const current = login;
    refreshing = request("/auth/v1/token?grant_type=refresh_token", {
      method: "POST", body: { refresh_token: current.refresh_token }, authenticated: false,
    }).then(token => { if (login === current) remember(token); }).finally(() => { refreshing = null; });
  }
  await refreshing;
}

function duration(milliseconds) {
  const seconds = Math.floor(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function showCalls(calls) {
  ui("calls").replaceChildren();
  for (const call of calls) {
    const node = ui("call").content.cloneNode(true);
    node.querySelector("summary").textContent = timeFormat.format(new Date(call.started_at)) + " · " + duration(call.duration_ms);
    const android = call.source === "android";
    node.querySelector(".call-meta").textContent = android ? "Android · บันทึกเสียงสองแทร็ก" : "Soniox stt-rt-v6" +
      (call.transcript_status === "partial" ? " · ถอดข้อความได้บางส่วน" : "");
    const transcript = node.querySelector(".transcript");
    transcript.hidden = android;
    if (android) {
      const media = node.querySelector('[data-track="windows"]');
      media.dataset.track = "media";
      media.textContent = "เปิดเสียงสื่อ Android";
      media.nextElementSibling.setAttribute("aria-label", "เสียงสื่อ Android");
    }
    for (const segment of call.segments) {
      const line = document.createElement("li");
      const track = segment.track === "mic" ? "ไมค์" : "เสียงออก Windows";
      line.textContent = `${duration(segment.start_ms)} · ${track} · ${segment.text}`;
      transcript.append(line);
    }
    if (!android && !transcript.children.length) {
      const empty = document.createElement("li");
      empty.textContent = "ไม่มีข้อความถอดเสียงในรอบนี้";
      transcript.append(empty);
    }
    for (const button of node.querySelectorAll("[data-track]")) {
      button.addEventListener("click", () => loadAudio(button, call));
    }
    ui("calls").append(node);
  }
}

async function loadAudio(button, call) {
  const audio = button.nextElementSibling;
  const extension = call.source === "android" ? ".wav" : ".ogg";
  const path = [call.workspace_id, call.owner_id, call.id, button.dataset.track + extension].map(encodeURIComponent).join("/");
  const label = button.textContent;
  button.disabled = true;
  button.textContent = "กำลังโหลด…";
  try {
    await refreshSession();
    const result = await request("/storage/v1/object/sign/vatha-call-audio/" + path, {
      method: "POST", body: { expiresIn: 900 },
    });
    audio.src = config.url + "/storage/v1" + result.signedURL;
    audio.hidden = false;
    audio.onerror = () => {
      button.hidden = false;
      button.textContent = "โหลดเสียงใหม่";
    };
    button.hidden = true;
    audio.play().catch(() => {});
  } catch {
    note.textContent = "เปิดแทร็กเสียงไม่ได้ · ลองรีเฟรชประวัติแล้วเปิดใหม่";
  } finally {
    button.textContent = label;
    button.disabled = false;
  }
}

async function loadCalls() {
  if (busy || !login) return;
  busy = true;
  ui("refresh-history").disabled = true;
  note.textContent = "กำลังโหลดประวัติสาย…";
  try {
    await refreshSession();
    const current = login;
    const calls = await request("/rest/v1/vatha_calls?status=eq.ready&select=id,workspace_id,owner_id,started_at,duration_ms,source,transcript_status,segments&order=started_at.desc&limit=30");
    if (login !== current) return;
    showCalls(calls);
    note.textContent = calls.length ? `สายล่าสุด ${calls.length} รายการ` : "ยังไม่มีสายที่บันทึกครบใน Vatha";
  } catch (error) {
    if (error.status === 401 || error.status === 400) remember(null);
    note.textContent = login ? "โหลดประวัติไม่สำเร็จ · ลองรีเฟรชอีกครั้ง" : "เซสชันหมดอายุ · ลงชื่อเข้าใช้อีกครั้ง";
  } finally {
    busy = false;
    ui("refresh-history").disabled = false;
  }
}

ui("login").addEventListener("submit", async event => {
  event.preventDefault();
  ui("sign-in").disabled = true;
  const body = { email: ui("email").value.trim(), password: ui("password").value };
  ui("password").value = "";
  note.textContent = "กำลังลงชื่อเข้าใช้…";
  try {
    remember(await request("/auth/v1/token?grant_type=password", { method: "POST", body, authenticated: false }));
    if (returnPath) {
      location.assign(returnPath);
      return;
    }
    await loadCalls();
  } catch {
    note.textContent = "ลงชื่อเข้าใช้ไม่สำเร็จ · ตรวจอีเมล รหัสผ่าน และการเชื่อมต่อ";
  } finally {
    ui("sign-in").disabled = false;
  }
});

ui("refresh-history").addEventListener("click", loadCalls);
ui("sign-out").addEventListener("click", () => {
  remember(null);
  ui("calls").replaceChildren();
  note.textContent = "ลงชื่อเข้าใช้เพื่อดูประวัติสาย";
});

fetch("/history/config", { signal: AbortSignal.timeout(5000) }).then(response => {
  if (!response.ok) throw new Error();
  return response.json();
}).then(settings => {
  config = settings;
  remember(login);
  if (login && returnPath) {
    const link = document.createElement("a");
    link.href = returnPath;
    link.textContent = mobilePage === "mobile-audio" ? "กลับไปหน้าถอดเสียงบนมือถือ" : "กลับไปหน้าโทรผ่าน Vatha";
    note.before(link);
    loadCalls();
  } else if (login) loadCalls();
  else note.textContent = "ลงชื่อเข้าใช้ด้วยบัญชี Vatha เพื่อดูประวัติสาย";
}).catch(() => { note.textContent = "เชื่อมต่อระบบประวัติ Vatha ไม่ได้"; });
