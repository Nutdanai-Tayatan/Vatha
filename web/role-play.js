"use strict";

const ui = id => document.getElementById(id);
const model = ui("voice-model");
const scenario = ui("scenario");
const status = ui("practice-status");
let configured = {};
let active = null;
let keyCheck = 0;

function controls() {
  model.disabled = scenario.disabled = Boolean(active);
  ui("start-practice").disabled = Boolean(active) || !configured[model.value];
  ui("stop-practice").disabled = !active;
}

async function checkKeys() {
  if (active) return;
  const attempt = ++keyCheck;
  configured = {};
  status.textContent = "กำลังตรวจ API key…";
  controls();
  try {
    const response = await fetch("/cloud-audio/status", { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error();
    const keys = await response.json();
    if (attempt !== keyCheck) return;
    configured = { gemini: keys.gemini, omnio: keys.soniox };
    if (!active) {
      status.textContent = configured[model.value]
        ? "พร้อมซ้อม · เมื่อเชื่อมต่อแล้วให้คุณทักลูกค้าก่อน"
        : `ตั้ง ${model.value === "gemini" ? "GEMINI_API_KEY" : "SONIOX_API_KEY"} ใน Vatha แล้วรีเฟรชหน้า`;
    }
  } catch {
    if (attempt !== keyCheck) return;
    configured = {};
    status.textContent = "ตรวจการตั้งค่า API key ไม่สำเร็จ · ลองรีเฟรชหน้า";
  }
  controls();
}

function addTurn(speaker, text = "") {
  const row = document.createElement("li");
  const label = document.createElement("strong");
  label.textContent = speaker + " ";
  const body = document.createElement("span");
  body.textContent = text;
  row.append(label, body);
  row.hidden = !text;
  ui("practice-turns").append(row);
  return body;
}

function showText(element, text) {
  element.textContent = text;
  element.parentElement.hidden = !text;
}

function playAudio(run, data, output) {
  if (!data) return;
  const pcm = Uint8Array.from(atob(data), char => char.charCodeAt(0));
  if (pcm.byteLength < 2 || pcm.byteLength % 2) return;
  const context = run.context;
  const start = Math.max(context.currentTime + .025, run.nextAudio);
  if (start - context.currentTime > 30) {
    finish(run, "เสียงตอบเข้าคิวมากเกินไป · เริ่มรอบใหม่เพื่อทดสอบอีกครั้ง");
    return;
  }
  const buffer = context.createBuffer(1, pcm.byteLength / 2, 24000);
  const samples = buffer.getChannelData(0);
  const bytes = new DataView(pcm.buffer);
  for (let i = 0; i < samples.length; i++) samples[i] = bytes.getInt16(i * 2, true) / 32768;
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(output.gain);
  const end = start + buffer.duration;
  output.sources.add(source);
  source.onended = () => {
    source.disconnect();
    output.sources.delete(source);
    if (output.ended && !output.sources.size) reportPosition(run, output, true);
  };
  output.tail = end;
  run.nextAudio = end;
  output.current.push({ start, end });
  source.start(start);
}

function makeOutput(run, index = null) {
  const gain = run.context.createGain();
  gain.connect(run.context.destination);
  return { index, gain, sources: new Set(), current: [],
    tail: 0, text: addTurn("ลูกค้าจำลอง") };
}

function reportPosition(run, output, done) {
  if (output.index === null || output.reported || run.socket.readyState !== WebSocket.OPEN) return;
  const now = run.context.currentTime;
  const seconds = output.current.reduce((sum, chunk) => sum +
    Math.max(0, Math.min(chunk.end, now) - chunk.start), 0);
  if (!done && !seconds) return;
  run.socket.send(JSON.stringify({ type: "position", output_index: output.index, played_s: seconds, done }));
  output.reported = done;
}

function cancelOutput(run, output) {
  if (output.cancelled) return;
  const now = run.context.currentTime;
  output.cancelled = true;
  output.gain.gain.setTargetAtTime(0, now, .004);
  for (const source of output.sources) source.stop(now + .02);
  if (output.tail === run.nextAudio) run.nextAudio = now + .02;
  reportPosition(run, output, true);
}

function handleOmnio(run, event) {
  const { type, output_index: index } = event;
  const output = run.outputs.get(index);
  if (type === "user_hearing") ui("practice-draft").textContent = event.final + event.nonfinal;
  if (type === "user_input") {
    ui("practice-draft").textContent = "";
    addTurn("คุณ", event.text);
  }
  if (type === "agent_output_start") run.outputs.set(index, makeOutput(run, index));
  if (type === "agent_output_text" && output) showText(output.text, output.text.textContent + event.text);
  if (type === "agent_output_audio" && output && !output.cancelled) playAudio(run, event.audio, output);
  if (type === "agent_output_end" && output) {
    output.ended = true;
    if (!output.sources.size) reportPosition(run, output, true);
  }
  if (type === "agent_output_cancel" && output) cancelOutput(run, output);
  if (type === "agent_output_heard" && output) showText(output.text, event.text);
}

function handleGemini(run, event) {
  const content = event.serverContent;
  if (!content) return;
  const heard = content.inputTranscription?.text;
  if (heard) {
    run.userLine ||= addTurn("คุณ");
    showText(run.userLine, run.userLine.textContent + heard);
  }
  if (content.inputTranscription?.finished) run.userLine = null;
  if (content.interrupted) {
    for (const output of run.outputs.values()) {
      if (output.sources.size) cancelOutput(run, output);
    }
    run.nextAudio = run.context.currentTime + .02;
    run.geminiOutput = null;
  }
  const spoken = content.outputTranscription?.text;
  const audio = (content.modelTurn?.parts || []).filter(part => part.inlineData?.mimeType?.startsWith("audio/pcm"));
  if (spoken || audio.length) {
    if (!run.geminiOutput) {
      run.geminiOutput = makeOutput(run);
      run.outputs.set(run.outputs.size, run.geminiOutput);
    }
    const output = run.geminiOutput;
    if (spoken) showText(output.text, output.text.textContent + spoken);
    for (const part of audio) playAudio(run, part.inlineData.data, output);
  }
  if (content.turnComplete) run.userLine = run.geminiOutput = null;
}

function finish(run, text) {
  if (active !== run) return;
  active = null;
  clearInterval(run.positions);
  clearTimeout(run.openDeadline);
  for (const output of run.outputs.values()) {
    if (output.sources.size) reportPosition(run, output, true);
  }
  run.stream?.getTracks().forEach(track => track.stop());
  run.worklet?.disconnect();
  run.socket?.close();
  run.context?.close().catch(() => {});
  ui("practice-draft").textContent = "";
  status.textContent = text;
  controls();
}

function onPacket(run, event) {
  if (event.type === "error") return finish(run, event.text);
  if (event.type === "interaction_ended" || event.type === "session_limit") {
    return finish(run, "จบรอบซ้อมแล้ว");
  }
  if (event.goAway) return finish(run, "Google จบการเชื่อมต่อ · เริ่มรอบใหม่ได้");
  if ("setupComplete" in event || event.type === "interaction_ready") {
    clearTimeout(run.openDeadline);
    run.ready = true;
    status.textContent = "กำลังซ้อม · ทักลูกค้าจำลองได้เลย";
  }
  if (run.provider === "omnio") handleOmnio(run, event);
  else handleGemini(run, event);
}

async function start() {
  if (active || !configured[model.value]) return;
  const run = active = { provider: model.value, scenario: scenario.value, outputs: new Map(), nextAudio: 0 };
  status.textContent = "กำลังขอใช้ไมค์และเปิดเซสชัน…";
  controls();
  try {
    run.context = new AudioContext({ sampleRate: 48000 });
    await run.context.resume();
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    if (active !== run) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    run.stream = stream;
    await run.context.audioWorklet.addModule("/role-play-mic.js");
    if (active !== run) return;
    run.worklet = new AudioWorkletNode(run.context, "practice-microphone");
    run.context.createMediaStreamSource(stream).connect(run.worklet);
    run.worklet.connect(run.context.destination);

    const url = new URL("/role-play/stream", location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    url.search = new URLSearchParams({ provider: run.provider, scenario: run.scenario });
    const socket = run.socket = new WebSocket(url);
    run.openDeadline = setTimeout(() => finish(run, "รอผู้ให้บริการนานเกินไป · ตรวจ API key และการเชื่อมต่อ"), 25000);
    run.worklet.port.onmessage = ({ data }) => {
      if (active !== run || !run.ready || socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount > 64000) return finish(run, "ส่งเสียงช้าเกินไป · เริ่มรอบใหม่เมื่อเครือข่ายพร้อม");
      socket.send(data);
    };
    socket.onmessage = ({ data }) => {
      if (active !== run) return;
      try {
        onPacket(run, JSON.parse(data));
      } catch {
        finish(run, "อ่านผลหรือเล่นเสียงของโมเดลไม่สำเร็จ");
      }
    };
    socket.onclose = () => finish(run, "การเชื่อมต่อจบรอบ · ตรวจ API key และโควตาหากยังไม่ได้เริ่มซ้อม");
    socket.onerror = () => finish(run, "เชื่อมต่อระบบ Role Play ไม่ได้ · ตรวจว่ามีรอบอื่นเปิดอยู่หรือไม่");
    if (run.provider === "omnio") {
      run.positions = setInterval(() => {
        for (const output of run.outputs.values()) reportPosition(run, output, false);
      }, 250);
    }
    ui("practice-turns").replaceChildren();
  } catch {
    finish(run, "เปิดไมโครโฟนหรือระบบเสียงไม่สำเร็จ · ตรวจสิทธิ์ไมค์ในเบราว์เซอร์");
  }
}

model.addEventListener("change", checkKeys);
ui("start-practice").addEventListener("click", start);
ui("stop-practice").addEventListener("click", () => active && finish(active, "จบรอบซ้อมแล้ว"));
window.addEventListener("pagehide", () => active && finish(active, "จบรอบซ้อมแล้ว"));
checkKeys();
