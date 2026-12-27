"use strict";

const ui = id => document.getElementById(id);
const rate = 16000;
const names = ["ไมค์", "เสียงออก Windows"];
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const Context = window.AudioContext || window.webkitAudioContext;
const chromium = Number(navigator.userAgentData?.brands.find(brand => brand.brand === "Chromium")?.version ??
  navigator.userAgent.match(/\b(?:Headless)?Chrome\/(\d+)/)?.[1]);
const firefox = Number(navigator.userAgent.match(/\bFirefox\/(\d+)/)?.[1]);
const supported = Boolean(Recognition && Context && (chromium >= 135 || firefox >= 160));
const micKey = "vatha.microphone";
let devices = [];
let refreshing = false;
let run = null;
let currentAudio = null;
let pendingPaint = false;
let sonioxReady = false;
let cloudCheck = 0;
ui("engine").value = new URLSearchParams(location.search).get("engine") === "soniox" ? "soniox" : "web";

const usesSoniox = () => ui("engine").value === "soniox";

function controls() {
  const active = run && !run.finished;
  ui("start").disabled = !(usesSoniox() ? sonioxReady : supported) || refreshing || active || !ui("microphone").value;
  ui("stop").disabled = !active || run.closed || run.stopping;
  ui("refresh").disabled = active || refreshing;
  ui("microphone").disabled = active || refreshing;
  ui("engine").disabled = Boolean(active);
  ui("language").disabled = ui("output-language").disabled = Boolean(active && run.cloud);
}

function readyStatus() {
  if (run && !run.finished) return;
  const text = usesSoniox() && !sonioxReady ? "ตั้ง SONIOX_API_KEY ใน Vatha แล้วกดค้นหาไมค์ใหม่" :
    !usesSoniox() && !supported ? "เปิดหน้านี้ด้วย Chrome รุ่นที่รองรับ Web Speech จากแทร็กเสียง" :
    ui("microphone").value ? "พร้อม · ทดสอบได้สูงสุด 10 นาทีต่อรอบ" : "เลือกไมค์จากรายการ หรือเชื่อมต่อไมค์แล้วค้นหาใหม่";
  ui("status").textContent = text;
}

async function checkCloud() {
  const check = ++cloudCheck;
  const cloud = usesSoniox();
  ui("soniox-setup").hidden = !cloud;
  ui("provider-note").textContent = cloud
    ? "เมื่อเริ่ม เสียงไมค์และเสียงที่ Windows เล่นจะถูกส่งให้ Soniox ถอดข้อความและมีค่า API · แจ้งคู่สนทนาก่อนเริ่มสายจริง"
    : "Web Speech ของเบราว์เซอร์อาจส่งเสียงไปประมวลผลเมื่อกดเริ่ม";
  ui("language-note").textContent = cloud
    ? "เลือกภาษาหลักของแต่ละฝั่งก่อนเริ่ม · รองรับคำพูดไทยสลับอังกฤษ"
    : "เปลี่ยนภาษาได้ระหว่างรอบ มีผลตั้งแต่ช่วงพูดถัดไป";
  if (cloud) {
    try {
      const response = await fetch("/cloud-audio/status");
      const { soniox } = await response.json();
      if (check === cloudCheck) sonioxReady = Boolean(soniox);
    } catch {
      if (check === cloudCheck) sonioxReady = false;
    }
  }
  if (check === cloudCheck && !refreshing) {
    readyStatus();
    controls();
  }
}

async function refreshMics() {
  refreshing = true;
  controls();
  const menu = ui("microphone");
  const selected = devices.find(mic => String(mic.id) === menu.value)?.name || localStorage.getItem(micKey);
  try {
    await checkCloud();
    const response = await fetch("/mic/devices");
    if (!response.ok) throw new Error();
    devices = (await response.json()).microphones;
    menu.replaceChildren(new Option(devices.length ? "เลือกไมโครโฟน" : "ไม่พบไมโครโฟน", ""));
    for (const mic of devices) menu.add(new Option(mic.name, String(mic.id)));
    const next = selected ? devices.find(mic => mic.name === selected) : devices.find(mic => /headset|hands.free/i.test(mic.name)) ||
      devices.find(mic => mic.default && !/steam streaming/i.test(mic.name)) ||
      devices.find(mic => !/steam streaming/i.test(mic.name)) || devices[0];
    if (next) menu.value = String(next.id);
    readyStatus();
  } catch {
    ui("status").textContent = "เปิดรายการไมค์จาก Vatha ไม่ได้";
  } finally {
    refreshing = false;
    controls();
  }
}

function formattedTime(seconds) {
  const ticks = Math.floor(seconds * 10);
  const minutes = String(Math.floor(ticks / 600)).padStart(2, "0");
  const remainder = String(Math.floor(ticks / 10) % 60).padStart(2, "0");
  return `${minutes}:${remainder}.${ticks % 10}`;
}

function redraw() {
  if (pendingPaint) return;
  pendingPaint = true;
  requestAnimationFrame(() => {
    pendingPaint = false;
    const turns = [...(run?.turns.values() || [])].sort((a, b) => a.start - b.start || a.track - b.track);
    const fragment = document.createDocumentFragment();
    for (const turn of turns) {
      const row = document.createElement("li");
      row.className = turn.track === 1 ? "turn output" : "turn";
      row.dataset.start = turn.start;
      row.dataset.source = turn.track;
      row.dataset.language = turn.language;
      const time = document.createElement("time");
      time.textContent = formattedTime(turn.start);
      const body = document.createElement("div");
      const head = document.createElement("div");
      head.className = "turn-head";
      const source = document.createElement("strong");
      source.textContent = names[turn.track];
      head.append(source);
      if (turn.end !== null && turns.some(other => other.track !== turn.track && other.end !== null &&
          other.end > turn.start && other.start < turn.end)) {
        const overlap = document.createElement("span");
        overlap.className = "turn-status";
        overlap.textContent = "เสียงซ้อนกัน";
        head.append(overlap);
      }
      if (run.finished && turn.packets.length) {
        const play = document.createElement("button");
        play.type = "button";
        play.className = "play";
        play.textContent = "ฟังช่วงนี้";
        play.addEventListener("click", () => playOriginal(turn));
        head.append(play);
      }
      body.append(head);
      for (const [text, className] of [[turn.text, "final"], [turn.draft, "draft"], [turn.status, "turn-status"]]) {
        if (!text) continue;
        const line = document.createElement("p");
        line.className = className;
        line.textContent = text;
        if (className !== "turn-status") line.lang = turn.language;
        body.append(line);
      }
      row.append(time, body);
      fragment.append(row);
    }
    ui("empty").hidden = turns.length > 0;
    ui("list").replaceChildren(fragment);
  });
}

function playOriginal(turn) {
  const bytes = turn.packets.reduce((sum, pcm) => sum + pcm.byteLength, 0);
  const header = new DataView(new ArrayBuffer(44));
  for (const [offset, text] of [[0, "RIFF"], [8, "WAVEfmt "], [36, "data"]]) {
    for (let i = 0; i < text.length; i++) header.setUint8(offset + i, text.charCodeAt(i));
  }
  header.setUint32(4, 36 + bytes, true);
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, rate, true);
  header.setUint32(28, rate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  header.setUint32(40, bytes, true);
  if (currentAudio) URL.revokeObjectURL(currentAudio);
  currentAudio = URL.createObjectURL(new Blob([header.buffer, ...turn.packets], { type: "audio/wav" }));
  ui("player-title").textContent = `${names[turn.track]} · ${formattedTime(turn.start)}`;
  ui("player-box").hidden = false;
  ui("player").src = currentAudio;
  ui("player").play().catch(() => {});
}

function tryTrackInput(context) {
  const track = context.createMediaStreamDestination().stream.getAudioTracks()[0];
  track.stop();
  const probe = new Recognition();
  try {
    probe.start(track);
    probe.abort();
    return false;
  } catch (error) {
    return error.name === "InvalidStateError";
  }
}

class TrackSpeech {
  constructor(current, index) {
    this.run = current;
    this.index = index;
    this.queue = [];
    this.job = null;
  }

  next() {
    if (this.job || !this.queue.length) {
      finished(this.run);
      return;
    }
    const turn = this.queue[0];
    if (turn.retry && turn.end === null) return;
    this.queue.shift();
    const context = this.run.context;
    const destination = context.createMediaStreamDestination();
    const streamTrack = destination.stream.getAudioTracks()[0];
    const silence = context.createConstantSource();
    silence.offset.value = 0;
    silence.connect(destination);
    silence.start();
    const speech = new Recognition();
    speech.lang = turn.language;
    speech.continuous = true;
    speech.interimResults = true;
    const job = this.job = { turn, destination, streamTrack, silence, speech, sent: 0, playAt: 0 };
    turn.status = "กำลังเปิด Web Speech…";
    speech.onstart = () => {
      if (this.job !== job) return;
      clearTimeout(job.timer);
      job.ready = true;
      turn.status = "";
      this.feed(turn);
      redraw();
    };
    speech.onresult = event => {
      if (this.job !== job) return;
      const final = [];
      const draft = [];
      for (const result of event.results) (result.isFinal ? final : draft).push(result[0].transcript.trim());
      if (final.length) turn.text = final.join(" ");
      turn.draft = draft.join(" ");
      redraw();
    };
    speech.onerror = event => {
      const code = event.error;
      if (code === "no-speech") {
        this.ended(job);
      } else {
        this.complete(job, code === "network" ? "Web Speech เชื่อมต่อไม่ได้" : `Web Speech ใช้งานไม่ได้ (${code})`);
      }
    };
    speech.onend = () => this.ended(job);
    try {
      speech.start(streamTrack);
      job.timer = setTimeout(() => this.complete(job, "Web Speech เริ่มช้าเกินไป"), 6500);
    } catch {
      this.complete(job, "เริ่ม Web Speech ไม่สำเร็จ");
    }
    redraw();
  }

  feed(turn) {
    const job = this.job;
    if (job?.turn !== turn || !job.ready || job.stopping) return;
    const context = this.run.context;
    while (job.sent < turn.packets.length) {
      const pcm = new DataView(turn.packets[job.sent++]);
      const samples = context.createBuffer(1, pcm.byteLength / 2, rate);
      const channel = samples.getChannelData(0);
      for (let i = 0; i < channel.length; i++) channel[i] = pcm.getInt16(i * 2, true) / 32768;
      const source = context.createBufferSource();
      source.buffer = samples;
      source.connect(job.destination);
      if (job.playAt < context.currentTime) job.playAt = context.currentTime + .15;
      source.start(job.playAt);
      job.playAt += samples.duration;
    }
    if (turn.end !== null) {
      const wait = Math.max(0, job.playAt - context.currentTime);
      job.stopping = true;
      job.timer = setTimeout(() => {
        job.speech.stop();
        job.timer = setTimeout(() => this.complete(job, "Web Speech ส่งผลช่วงท้ายไม่ทัน"), 5500);
      }, (wait + .24) * 1000);
    }
  }

  ended(job) {
    if (this.job !== job) return;
    const { turn } = job;
    const played = turn.end !== null && job.sent === turn.packets.length &&
      this.run.context.currentTime >= job.playAt - .04;
    if (played) {
      this.complete(job, turn.text ? "" : "ไม่พบคำพูดที่ถอดได้");
    } else if (!turn.retry) {
      turn.retry = true;
      this.queue.unshift(turn);
      this.complete(job, "รอถอดช่วงนี้ใหม่");
    } else {
      this.complete(job, "Web Speech หยุดก่อนรับเสียงครบ");
    }
  }

  complete(job, status) {
    if (this.job !== job) return;
    this.job = null;
    clearTimeout(job.timer);
    job.speech.abort();
    job.streamTrack.stop();
    job.silence.stop();
    job.turn.status = status;
    job.turn.draft = "";
    redraw();
    queueMicrotask(() => this.next());
  }
}

function finished(current) {
  if (!current.closed || current.finished || current.engines.some(engine => engine.job || engine.queue.length)) return;
  current.finished = true;
  current.context?.close().catch(() => {});
  ui("status").textContent = current.error ||
    (current.turns.size ? "จบรอบแล้ว · กดฟังเสียงแต่ละช่วงเพื่อตรวจผลได้" : "จบรอบแล้ว · ไม่พบช่วงเสียงพูด");
  controls();
  redraw();
}

function eventFor(current, message) {
  if (message instanceof ArrayBuffer) {
    if (message.byteLength < 7 || (message.byteLength - 5) % 2) return;
    const data = new DataView(message);
    const track = data.getUint8(0);
    const turn = current.turns.get(`${track}:${data.getUint32(1, true)}`);
    if (!turn) return;
    turn.packets.push(message.slice(5));
    current.engines[track]?.feed(turn);
    return;
  }
  const event = JSON.parse(message);
  const engine = current.engines[event.track];
  const key = `${event.track}:${event.id}`;
  switch (event.type) {
    case "ready":
      current.ready.add(event.track);
      ui("track-" + event.track).textContent = event.track === 0 ? current.mic.name : "พร้อมรับเสียงจากทุกแอป";
      if (current.ready.size === 2 && !current.stopping) {
        ui("status").textContent = "กำลังรับเสียงสองฝั่ง · พูดหรือเริ่มสายได้เลย";
      }
      break;
    case "meter":
      ui("meter-" + event.track).value = event.level;
      break;
    case "turn_start": {
      const primaryLanguage = ui("language").value;
      const language = event.track === 1 ? ui("output-language").value || primaryLanguage : primaryLanguage;
      const turn = {
        track: event.track, start: event.start, end: null, language, packets: [],
        text: "", draft: "", status: "รอถอดเสียง…",
      };
      current.turns.set(key, turn);
      if (engine) {
        engine.queue.push(turn);
        engine.next();
      }
      redraw();
      break;
    }
    case "turn_end": {
      const turn = current.turns.get(key);
      if (!turn) break;
      turn.end = event.end;
      engine?.feed(turn);
      engine?.next();
      redraw();
      break;
    }
    case "transcript": {
      const turn = current.turns.get(key);
      if (!turn) break;
      turn.text = event.text;
      turn.draft = event.draft;
      turn.status = event.done ? (event.text ? "" : "ไม่พบคำที่ถอดได้") : "";
      turn.transcribed = event.done;
      redraw();
      break;
    }
    case "error":
      current.error = names[event.track] ? `เปิดหรือรับ${names[event.track]}ไม่สำเร็จ · ${event.text}` : event.text;
      if (names[event.track]) ui("track-" + event.track).textContent = "รับเสียงไม่สำเร็จ";
      break;
    case "done":
      current.complete = true;
      break;
  }
}

async function start() {
  if (run && !run.finished) return;
  const mic = devices.find(device => String(device.id) === ui("microphone").value);
  const cloud = usesSoniox();
  if (!(cloud ? sonioxReady : supported) || !mic) return;
  let context;
  try {
    if (!cloud) {
      context = new Context({ sampleRate: rate });
      if (!tryTrackInput(context)) throw new Error();
    }
  } catch {
    context?.close().catch(() => {});
    ui("status").textContent = "เบราว์เซอร์นี้เปิด Web Speech จากสองแทร็กไม่ได้ · ลองใช้ Chrome";
    return;
  }
  const current = run = { mic, context, cloud, turns: new Map(), ready: new Set(),
    engines: [] };
  if (!cloud) current.engines = names.map((_, index) => new TrackSpeech(current, index));
  ui("player").pause();
  ui("player").removeAttribute("src");
  ui("player-box").hidden = true;
  if (currentAudio) URL.revokeObjectURL(currentAudio);
  currentAudio = null;
  ui("status").textContent = "กำลังเปิดไมค์และเสียงออก Windows…";
  for (const index of [0, 1]) ui("track-" + index).textContent = "กำลังเปิด…";
  controls();
  redraw();
  try {
    await context?.resume();
  } catch {
    current.error = "เบราว์เซอร์เปิดระบบเสียงไม่ได้";
    current.closed = true;
    finished(current);
    return;
  }
  if (current.stopping) {
    current.closed = true;
    finished(current);
    return;
  }
  const url = new URL("/conversation/stream", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  url.search = new URLSearchParams({ id: mic.id, name: mic.name });
  if (cloud) {
    const language = ui("language").value;
    url.searchParams.set("engine", "soniox");
    url.searchParams.set("language", language);
    url.searchParams.set("output_language", ui("output-language").value || language);
  }
  const socket = current.socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  socket.onmessage = event => eventFor(current, event.data);
  socket.onerror = () => { current.error = "เชื่อมต่อ Vatha บนเครื่องไม่ได้"; };
  socket.onclose = () => {
    current.closed = true;
    if (!current.complete && !current.stopping) current.error ||= "การเชื่อมต่อปิดก่อนจบรอบ";
    for (const turn of current.turns.values()) {
      if (cloud && !turn.transcribed) turn.status = "ช่วงนี้ยังไม่ได้รับผลฉบับยืนยัน";
      if (turn.end !== null) continue;
      turn.end = turn.start + turn.packets.reduce((sum, pcm) => sum + pcm.byteLength, 0) / (2 * rate);
      current.engines[turn.track]?.feed(turn);
    }
    for (const index of [0, 1]) {
      ui("meter-" + index).value = 0;
      if (current.ready.has(index)) ui("track-" + index).textContent = "หยุดรับเสียงแล้ว";
      current.engines[index]?.next();
    }
    if (!current.finished) ui("status").textContent = current.error || "หยุดรับเสียงแล้ว · กำลังถอดช่วงท้าย…";
    controls();
    finished(current);
  };
}

function stop() {
  if (!run || run.finished || run.stopping) return;
  run.stopping = true;
  if (run.socket?.readyState === WebSocket.OPEN) run.socket.send("stop");
  else run.socket?.close();
  ui("status").textContent = "กำลังหยุดรับเสียงและถอดช่วงท้าย…";
  controls();
}

ui("microphone").addEventListener("change", () => {
  const mic = devices.find(device => String(device.id) === ui("microphone").value);
  if (mic) localStorage.setItem(micKey, mic.name);
  readyStatus();
  controls();
});
ui("engine").addEventListener("change", checkCloud);
ui("refresh").addEventListener("click", refreshMics);
ui("start").addEventListener("click", start);
ui("stop").addEventListener("click", stop);
for (const field of [ui("language"), ui("output-language")]) {
  const key = `vatha.${field.id}`;
  const saved = localStorage.getItem(key);
  if (Array.from(field.options).some(option => option.value === saved)) field.value = saved;
  field.addEventListener("change", () => localStorage.setItem(key, field.value));
}
window.addEventListener("pagehide", () => run?.socket?.close());
refreshMics();
