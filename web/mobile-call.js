import { joinCallChannel } from "/mobile-call-signaling.js";
import { hasTranscriptLogin, startTranscription } from "/mobile-stt.js";

const ui = id => document.getElementById(`call-${id}`);
const invited = location.hash.slice(1);
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const guest = Boolean(invited);
const audio = ui("remote-audio");
const AudioContextType = window.AudioContext || window.webkitAudioContext;
const callDuration = 60_000;
let active;

const setStatus = message => { ui("status").textContent = message; };

function updateControls() {
  ui("start").hidden = Boolean(active);
  ui("end").hidden = !active;
  ui("end").disabled = Boolean(active?.ending);
  ui("model").disabled = Boolean(active);
  ui("login").hidden = guest || Boolean(active) || hasTranscriptLogin();
  ui("start").disabled = guest ? !idPattern.test(invited) : !hasTranscriptLogin();
}

function updateTranscript(index, { final, draft, error = "" }) {
  const side = index === 0 ? "local" : "remote";
  ui(`${side}-final`).textContent = final;
  ui(`${side}-draft`).textContent = draft;
  ui(`${side}-error`).textContent = error;
}

function send(call, type, fields = {}) {
  call.channel?.broadcast({ type, from: call.id, to: call.peerId, ...fields });
}

function schedule(call, delay, action) {
  clearTimeout(call.deadline);
  call.deadline = setTimeout(action, delay);
}

async function finish(call, message, notify = true) {
  if (active !== call || call.ending) return;
  call.ending = true;
  clearTimeout(call.deadline);
  clearTimeout(call.disconnectTimer);
  clearInterval(call.hello);
  ui("invite").hidden = true;
  ui("play").hidden = true;
  updateControls();
  if (notify && call.peerId) send(call, "end");
  call.channel?.close();
  call.mic?.getTracks().forEach(track => track.stop());
  call.peer?.close();
  audio.srcObject = null;
  if (call.transcription) {
    setStatus("กำลังสรุปข้อความช่วงท้าย…");
    const results = await call.transcription.finish().catch(() => [false]);
    if (results.some(result => !result)) message += " · บทถอดเสียงอาจขาดบางช่วง";
  }
  call.abort.abort();
  call.context?.close().catch(() => {});
  active = null;
  updateControls();
  setStatus(message);
}

function playRemote(call) {
  return audio.play().then(() => {
    if (active === call) ui("play").hidden = true;
  }).catch(() => {
    if (active === call && !call.ending) ui("play").hidden = false;
  });
}

function markReady(call) {
  call.mic.getAudioTracks().forEach(track => { track.enabled = true; });
  setStatus("พร้อมคุย · กำลังถอดเสียงทั้งสองฝั่ง");
  schedule(call, callDuration, () => finish(call, "ครบ 60 วินาที · จบสายทดสอบ"));
}

async function beginTranscription(call) {
  if (guest || call.ending || call.startingText || !call.remote || call.peer.connectionState !== "connected") return;
  call.startingText = true;
  setStatus("เชื่อมสายแล้ว · รอ Soniox พร้อมก่อนพูด");
  schedule(call, 27_000, () => finish(call, "Soniox เริ่มถอดเสียงไม่ทัน · ลองสร้างสายใหม่"));
  try {
    const { context } = call;
    await context.resume();
    call.abort.signal.throwIfAborted();
    const silence = context.createGain();
    silence.gain.value = 0;
    silence.connect(context.destination);
    call.transcription = await startTranscription({
      context, silence, signal: call.abort.signal, model: call.model, languages: ["th", "th"],
      sources: [context.createMediaStreamSource(call.mic), context.createMediaStreamSource(call.remote)],
      onUpdate(index, result) { if (active === call) updateTranscript(index, result); },
    });
    if (active !== call || call.ending) return;
    send(call, "ready");
    markReady(call);
  } catch (error) {
    if (active === call && !call.ending) finish(call, error.message);
  }
}

function connectAudio(call) {
  const peer = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }] });
  for (const track of call.mic.getAudioTracks()) peer.addTrack(track, call.mic);
  peer.onicecandidate = ({ candidate }) => {
    if (candidate && call.peerId && !call.ending) send(call, "ice", { candidate: candidate.toJSON() });
  };
  peer.ontrack = ({ track }) => {
    if (call.ending) return;
    call.remote = new MediaStream([track]);
    audio.srcObject = call.remote;
    playRemote(call);
    beginTranscription(call);
  };
  peer.onconnectionstatechange = () => {
    if (call.ending) return;
    clearTimeout(call.disconnectTimer);
    if (peer.connectionState === "connected") {
      if (guest && !call.ready) setStatus("เชื่อมสายแล้ว · รอ Vatha เริ่มถอดเสียง");
      beginTranscription(call);
    } else if (peer.connectionState === "failed") {
      finish(call, "เชื่อมเสียงไม่ได้ · ลองให้สองเครื่องใช้ Wi-Fi เดียวกันแล้วสร้างสายใหม่");
    } else if (peer.connectionState === "disconnected") {
      call.disconnectTimer = setTimeout(() => finish(call, "การเชื่อมต่อเสียงขาด · จบสาย"), 5_000);
    }
  };
  return peer;
}

async function setRemote(call, description) {
  await call.peer.setRemoteDescription(description);
  for (const candidate of call.pendingIce.splice(0)) await call.peer.addIceCandidate(candidate);
}

async function handleMessage(call, message) {
  if (call.ending || !message || !idPattern.test(message.from) || message.from === call.id) return;
  const { from, to, type } = message;
  const peer = call.peer;
  if (!guest && type === "hello" && !call.peerId && !to) {
    call.peerId = from;
    ui("invite").hidden = true;
    setStatus("คู่สนทนาเข้าร่วมแล้ว · กำลังเชื่อมเสียง…");
    schedule(call, 19_000, () => finish(call, "เชื่อมเสียงไม่ทัน · ลองทดสอบโดยใช้ Wi-Fi เดียวกัน"));
    await peer.setLocalDescription(await peer.createOffer());
    send(call, "offer", { description: peer.localDescription });
    return;
  }
  if (to !== call.id || (call.peerId && from !== call.peerId)) return;
  // An ICE event can reach the guest before the host's offer.
  if (type === "ice") {
    if (peer.remoteDescription) await peer.addIceCandidate(message.candidate);
    else if (call.pendingIce.length < 64) call.pendingIce.push(message.candidate);
    return;
  }
  if (guest && type === "offer" && !call.peerId) {
    call.peerId = from;
    clearInterval(call.hello);
    setStatus("กำลังเชื่อมเสียง…");
    schedule(call, 47_000, () => finish(call, "เริ่มสายไม่สำเร็จ · ขอให้ผู้โทรสร้างลิงก์ใหม่"));
    await setRemote(call, message.description);
    await peer.setLocalDescription(await peer.createAnswer());
    send(call, "answer", { description: peer.localDescription });
  } else if (!guest && type === "answer" && peer.signalingState === "have-local-offer") {
    await setRemote(call, message.description);
  } else if (guest && type === "ready" && call.peerId && !call.ready) {
    call.ready = true;
    markReady(call);
  } else if (type === "end" && call.peerId) {
    finish(call, "คู่สนทนาจบสายแล้ว", false);
  }
}

async function start() {
  if (active) return;
  const call = { id: crypto.randomUUID(), abort: new AbortController(), pendingIce: [],
    model: ui("model").value, signals: Promise.resolve() };
  active = call;
  updateControls();
  updateTranscript(0, { final: "", draft: "" });
  updateTranscript(1, { final: "", draft: "" });
  setStatus("รออนุญาตให้ใช้ไมโครโฟน…");
  try {
    if (!guest) {
      call.context = new AudioContextType();
      call.context.resume().catch(() => {});
    }
    const mic = await navigator.mediaDevices.getUserMedia({ audio: {
      echoCancellation: true, noiseSuppression: true, autoGainControl: true,
    } });
    if (active !== call || call.ending) { mic.getTracks().forEach(track => track.stop()); return; }
    call.mic = mic;
    for (const track of mic.getAudioTracks()) {
      track.enabled = false;
      track.onended = () => finish(call, "ไมโครโฟนหยุดทำงาน · จบสาย");
    }
    call.peer = connectAudio(call);
    setStatus("กำลังเชื่อมระบบรับสาย…");
    schedule(call, 13_000, () => finish(call, "เชื่อมระบบรับสายไม่ทัน · ลองอีกครั้ง"));
    const room = guest ? invited : crypto.randomUUID();
    call.channel = await joinCallChannel(room, call.abort.signal, message => {
      call.signals = call.signals.then(() => handleMessage(call, message)).catch(() => {
        finish(call, "ตั้งค่าเสียงระหว่างสองเครื่องไม่สำเร็จ · ลองสร้างสายใหม่");
      });
    }, () => finish(call, "การเชื่อมต่อ Vatha ขาด · จบสาย"));
    if (active !== call || call.ending) { call.channel.close(); return; }
    if (guest) {
      setStatus("กำลังติดต่อผู้โทร…");
      send(call, "hello");
      call.hello = setInterval(() => send(call, "hello"), 1_200);
      schedule(call, 14_000, () => finish(call, "สายนี้ยังไม่พร้อมหรือหมดอายุ · ขอให้ผู้โทรสร้างลิงก์ใหม่"));
    } else {
      ui("invite-url").value = new URL(`/mobile-call#${room}`, location.origin).href;
      ui("invite").hidden = false;
      setStatus("รอคู่สนทนากดรับสาย · ลิงก์ใช้ได้ 3 นาที");
      schedule(call, 180_000, () => finish(call, "ลิงก์หมดอายุ · กดสร้างสายทดสอบใหม่"));
    }
  } catch (error) {
    const message = ["NotAllowedError", "NotFoundError", "NotReadableError"].includes(error.name)
      ? "เปิดไมโครโฟนไม่ได้ · ตรวจสิทธิ์ไมโครโฟน แล้วลองใหม่"
      : error.message;
    finish(call, message);
  }
}

if (guest) {
  ui("title").textContent = "รับสาย Vatha";
  ui("intro").textContent = "กดรับสายและอนุญาตไมโครโฟนเพื่อคุยกับผู้ที่ส่งลิงก์นี้";
  ui("start").textContent = "รับสาย";
  ui("settings").hidden = true;
  ui("transcript").hidden = true;
}
updateControls();
if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection || (!guest && !AudioContextType)) {
  ui("start").disabled = true;
  setStatus("เบราว์เซอร์นี้โทรผ่าน Vatha ไม่ได้ · เปิดลิงก์ด้วย Chrome หรือ Safari รุ่นล่าสุด");
} else {
  const guestStatus = idPattern.test(invited) ? "พร้อมรับสาย" : "ลิงก์ไม่ถูกต้อง · ขอให้ผู้โทรส่งลิงก์ใหม่";
  const hostStatus = hasTranscriptLogin() ? "พร้อมสร้างสาย" : "ลงชื่อเข้าใช้ก่อนสร้างสาย";
  setStatus(guest ? guestStatus : hostStatus);
  ui("start").addEventListener("click", start);
}
ui("end").addEventListener("click", () => { if (active) finish(active, "จบสายแล้ว"); });
ui("play").addEventListener("click", () => { if (active) playRemote(active); });
ui("copy").addEventListener("click", async () => {
  const link = ui("invite-url");
  try {
    await navigator.clipboard.writeText(link.value);
    if (active && !active.peerId) setStatus("คัดลอกลิงก์แล้ว · ส่งให้คู่สนทนาแล้วรอรับสาย");
  } catch {
    link.select();
    link.setSelectionRange(0, link.value.length);
  }
});
if (navigator.share) {
  ui("share").hidden = false;
  ui("share").addEventListener("click", () => {
    navigator.share({ title: "รับสาย Vatha", url: ui("invite-url").value }).catch(() => {});
  });
}
window.addEventListener("pagehide", () => { if (active) finish(active, "จบสายแล้ว"); });
window.addEventListener("hashchange", () => location.reload());
