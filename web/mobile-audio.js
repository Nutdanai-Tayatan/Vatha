"use strict";

import { hasTranscriptLogin, startTranscription } from "/mobile-stt.js";

const get = id => document.getElementById(`mobile-${id}`);
const startButton = get("start");
const playButton = get("play");
const stopButton = get("stop");
const clipInput = get("clip");
const status = get("status");
const clipStatus = get("clip-status");
const model = get("model");
const micLanguage = get("mic-language");
const clipLanguage = get("clip-language");
const loginLink = get("login");
const hosted = !["127.0.0.1", "localhost"].includes(location.hostname);
const levels = [get("mic-level"), get("clip-level")];
const outputs = ["mic", "clip"].map(track => ({
  audio: get(`${track}-audio`),
  download: get(`${track}-download`),
  text: get(`${track}-text`),
  final: get(`${track}-final`),
  draft: get(`${track}-draft`),
  error: get(`${track}-error`),
}));
const AudioContextType = window.AudioContext || window.webkitAudioContext;
const supported = Boolean(window.isSecureContext && navigator.mediaDevices?.getUserMedia &&
  AudioContextType && window.MediaRecorder);
let active = null;

function setButtons(phase) {
  startButton.disabled = !supported || phase !== "idle";
  clipInput.disabled = phase !== "idle";
  playButton.disabled = phase !== "recording";
  stopButton.disabled = phase !== "recording";
  model.disabled = phase !== "idle";
  micLanguage.disabled = phase !== "idle" || !model.value;
  clipLanguage.disabled = micLanguage.disabled;
}

function updateTranscript(index, { final, draft, error = "" }) {
  const output = outputs[index];
  output.final.textContent = final;
  output.draft.textContent = draft;
  output.error.textContent = error;
}

function updateModel() {
  get("model-note").textContent = model.value
    ? "เมื่อเริ่ม ระบบส่งเสียงสองแทร็กให้ Soniox ถอดสดด้วยบัญชีทดสอบ Vatha"
    : "ไฟล์เสียงอยู่ชั่วคราวในเบราว์เซอร์และเปิดฟังได้เมื่อจบรอบ";
  loginLink.hidden = !model.value || hasTranscriptLogin();
  updateClipStatus();
  setButtons("idle");
}

function testSignal(context) {
  const rate = context.sampleRate;
  const buffer = context.createBuffer(1, rate * 4, rate);
  const samples = buffer.getChannelData(0);
  for (let index = 0; index < samples.length; index += 1) {
    const time = index / rate;
    const beat = time % 1;
    const envelope = Math.max(0, Math.min(1, beat / 0.015, (0.25 - beat) / 0.03));
    const frequency = Math.floor(time) % 2 === 0 ? 520 : 660;
    samples[index] = 0.32 * envelope * Math.sin(2 * Math.PI * frequency * time);
  }
  return buffer;
}

function createRecorder(stream) {
  // Let the browser choose a playable container, such as MP4 on Safari or WebM on Chrome.
  const recorder = new MediaRecorder(stream);
  const chunks = [];
  const result = new Promise(resolve => {
    recorder.addEventListener("dataavailable", event => {
      if (event.data.size) chunks.push(event.data);
    });
    recorder.addEventListener("stop", () => {
      const type = chunks[0]?.type || recorder.mimeType;
      resolve(chunks.length ? new Blob(chunks, { type }) : null);
    }, { once: true });
    recorder.addEventListener("error", () => resolve(null), { once: true });
  });
  return { recorder, result };
}

function clearResults() {
  for (const output of outputs) {
    if (output.url) URL.revokeObjectURL(output.url);
    output.url = null;
    output.audio.removeAttribute("src");
    output.audio.load();
    output.audio.hidden = true;
    output.download.removeAttribute("href");
    output.download.hidden = true;
  }
}

function showResult(blob, index) {
  if (!blob?.size) return;
  const output = outputs[index];
  const extension = blob.type.includes("mp4") ? "m4a" :
    blob.type.includes("ogg") ? "ogg" : blob.type.includes("wav") ? "wav" : "webm";
  output.url = URL.createObjectURL(blob);
  output.audio.src = output.url;
  output.audio.hidden = false;
  output.download.href = output.url;
  output.download.download = `vatha-${index === 0 ? "mic" : "sample"}.${extension}`;
  output.download.hidden = false;
}

function updateLevels(run) {
  if (active !== run || run.phase !== "recording") return;
  run.meters.forEach(({ analyser, samples }, index) => {
    analyser.getByteTimeDomainData(samples);
    let peak = 0;
    for (const sample of samples) peak = Math.max(peak, Math.abs(sample - 128));
    levels[index].value = peak / 128;
  });
  run.frame = requestAnimationFrame(() => updateLevels(run));
}

function release(run) {
  clearTimeout(run.limit);
  cancelAnimationFrame(run.frame);
  run.controller.abort();
  run.player?.stop();
  for (const track of run.mic?.getTracks() || []) track.stop();
  for (const track of run.output?.stream.getTracks() || []) track.stop();
  run.context?.close().catch(() => {});
  for (const meter of levels) meter.value = 0;
}

async function stopRecording(reason = "") {
  const run = active;
  if (!run || run.phase !== "recording") return;
  run.phase = "stopping";
  setButtons(run.phase);
  clearTimeout(run.limit);
  cancelAnimationFrame(run.frame);
  status.textContent = "กำลังเตรียมไฟล์เสียง…";
  for (const { recorder } of run.recorders) {
    if (recorder.state !== "inactive") recorder.stop();
  }
  const [results, transcripts] = await Promise.all([
    Promise.all(run.recorders.map(({ result }) => result)),
    run.transcription?.finish().catch(() => [false]),
  ]);
  if (active !== run) return;
  release(run);
  active = null;
  setButtons("idle");
  results.forEach(showResult);
  const complete = results.every(Boolean);
  const message = complete
    ? (run.played ? "บันทึกเสร็จแล้ว เปิดฟังทั้งสองแทร็กได้" : "บันทึกเสร็จแล้ว รอบนี้ยังไม่ได้กดเล่นเสียงตัวอย่าง")
    : "บันทึกได้ไม่ครบทั้งสองแทร็ก ลองเปิดหน้าเดิมแล้วเริ่มใหม่";
  const incomplete = transcripts?.some(result => !result) ? "ข้อความอาจมาไม่ครบ" : "";
  status.textContent = [reason, message, incomplete].filter(Boolean).join(" · ");
}

startButton.addEventListener("click", async () => {
  if (active || !supported) return;
  if (model.value && !hasTranscriptLogin()) {
    loginLink.hidden = false;
    status.textContent = "ลงชื่อเข้าใช้ก่อนถอดสด หรือเลือกบันทึกเสียงอย่างเดียว";
    return;
  }
  const run = { phase: "starting", recorders: [], controller: new AbortController() };
  active = run;
  setButtons(run.phase);
  status.textContent = "กำลังขอสิทธิ์ใช้ไมโครโฟน…";
  try {
    run.context = new AudioContextType();
    // Start the audio context in the click gesture to allow playback on mobile.
    run.context.resume().catch(() => {});
    run.mic = await navigator.mediaDevices.getUserMedia({ audio: {
      echoCancellation: false, noiseSuppression: false, autoGainControl: false,
    } });
    if (active !== run) {
      release(run);
      return;
    }
    const file = clipInput.files[0];
    if (file) {
      try {
        run.clip = await run.context.decodeAudioData(await file.arrayBuffer());
      } catch {
        throw new Error("อ่านไฟล์เสียงไม่ได้ ลองไฟล์ MP3, M4A หรือ WAV");
      }
    } else if (model.value) {
      const response = await fetch("/mobile-sample.mp3", { signal: run.controller.signal });
      if (!response.ok) throw new Error("โหลดเสียงพูดตัวอย่างไม่ได้ ลองเลือกไฟล์เสียงจากเครื่อง");
      run.clip = await run.context.decodeAudioData(await response.arrayBuffer());
    } else {
      run.clip = testSignal(run.context);
    }
    if (active !== run) return;
    if (document.hidden) throw new Error("กลับมาที่หน้า Vatha แล้วเริ่มบันทึกอีกครั้ง");
    if (run.context.state !== "running") await run.context.resume();
    if (active !== run) return;
    if (document.hidden) throw new Error("กลับมาที่หน้า Vatha แล้วเริ่มบันทึกอีกครั้ง");

    const micSource = run.context.createMediaStreamSource(run.mic);
    const clipMeter = run.context.createAnalyser();
    const micMeter = run.context.createAnalyser();
    run.meters = [micMeter, clipMeter].map(analyser => ({
      analyser, samples: new Uint8Array(analyser.fftSize),
    }));
    const silent = run.context.createGain();
    silent.gain.value = 0;
    micSource.connect(micMeter);
    micMeter.connect(silent);
    silent.connect(run.context.destination);
    run.output = run.context.createMediaStreamDestination();
    clipMeter.connect(run.output);
    clipMeter.connect(run.context.destination);
    // Keep the sample destination clock running during the mic-only part of the test.
    run.silence = run.context.createConstantSource();
    run.silence.offset.value = 0;
    run.silence.connect(clipMeter);
    run.silence.start();

    outputs.forEach((output, index) => {
      output.text.hidden = !model.value;
      updateTranscript(index, { final: "", draft: "" });
    });
    if (model.value) {
      status.textContent = "กำลังเชื่อม Soniox สำหรับทั้งสองแทร็ก…";
      run.transcription = await startTranscription({
        context: run.context,
        sources: [micSource, clipMeter],
        silence: silent,
        model: model.value,
        languages: [micLanguage.value, clipLanguage.value || (file ? micLanguage.value : "en")],
        onUpdate: (index, result) => { if (active === run) updateTranscript(index, result); },
        signal: run.controller.signal,
      });
      if (active !== run) return;
      if (document.hidden) throw new Error("กลับมาที่หน้า Vatha แล้วเริ่มบันทึกอีกครั้ง");
    }

    run.recorders = [createRecorder(run.mic), createRecorder(run.output.stream)];
    for (const { recorder } of run.recorders) {
      recorder.addEventListener("error", () => stopRecording("เบราว์เซอร์หยุดบันทึกเพราะเกิดข้อผิดพลาด"));
      recorder.start(1000);
    }
    clearResults();
    run.phase = "recording";
    run.mic.getAudioTracks()[0].addEventListener("ended", () => stopRecording("ไมโครโฟนหยุดทำงาน"));
    run.limit = setTimeout(() => stopRecording("ครบ 60 วินาทีแล้ว"), 60_000);
    setButtons(run.phase);
    status.textContent = model.value
      ? "กำลังถอดเสียงสดทั้งสองแทร็ก ลองพูดก่อน แล้วกดเล่นเสียงตัวอย่าง"
      : "กำลังบันทึกทั้งสองแทร็ก ลองพูดก่อน แล้วกดเล่นเสียงตัวอย่าง";
    updateLevels(run);
  } catch (error) {
    if (active !== run) return;
    for (const { recorder } of run.recorders) {
      if (recorder.state !== "inactive") recorder.stop();
    }
    release(run);
    active = null;
    setButtons("idle");
    status.textContent = error.name === "NotAllowedError"
      ? "ยังไม่ได้อนุญาตให้ใช้ไมโครโฟน ตรวจสิทธิ์ของเว็บแล้วลองใหม่"
      : (error.name === "Error" ? error.message : "เริ่มบันทึกไม่ได้ ลองเปิดใน Safari หรือ Chrome แล้วตรวจไมโครโฟน");
    if (model.value && status.textContent.includes("ลงชื่อเข้าใช้")) loginLink.hidden = false;
  }
});

playButton.addEventListener("click", async () => {
  const run = active;
  if (run?.phase !== "recording") return;
  playButton.disabled = true;
  try {
    if (run.context.state !== "running") await run.context.resume();
    if (run !== active || run.phase !== "recording") return;
    const player = run.context.createBufferSource();
    player.buffer = run.clip;
    player.connect(run.meters[1].analyser);
    player.addEventListener("ended", () => {
      player.disconnect();
      if (run.player === player) run.player = null;
      if (run !== active || run.phase !== "recording") return;
      playButton.disabled = false;
      status.textContent = "เสียงตัวอย่างจบแล้ว กดเล่นซ้ำเพื่อพูดทับ หรือกดหยุดเพื่อฟังผล";
    }, { once: true });
    player.start(0, 0, Math.min(run.clip.duration, 20));
    run.player = player;
    run.played = true;
    status.textContent = "กำลังเล่นเสียงตัวอย่าง จะเงียบเพื่อเช็กแยกฝั่งหรือลองพูดทับก็ได้";
  } catch {
    if (run === active && run.phase === "recording") {
      playButton.disabled = false;
      status.textContent = "เล่นเสียงตัวอย่างไม่ได้ ลองกดเล่นอีกครั้ง";
    }
  }
});

function updateClipStatus() {
  const file = clipInput.files[0];
  if (file?.size > 12_000_000) {
    clipInput.value = "";
    clipStatus.textContent = "ไฟล์ใหญ่เกิน 12 MB จึงจะใช้เสียงตัวอย่างแทน";
    return;
  }
  clipStatus.textContent = file
    ? `เลือก ${file.name} แล้ว จะเล่นช่วงแรกไม่เกิน 20 วินาที`
    : (model.value
      ? "ถ้าไม่เลือกไฟล์ จะใช้เสียงพูดภาษาอังกฤษตัวอย่าง เลือกไฟล์ของคุณได้หากต้องการทดสอบคลิปภาษาไทย"
      : "ถ้าไม่เลือกไฟล์ จะใช้เสียงสัญญาณตัวอย่างในหน้า");
}
clipInput.addEventListener("change", updateClipStatus);

stopButton.addEventListener("click", () => stopRecording());
model.addEventListener("change", updateModel);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopRecording("หยุดบันทึกเมื่อออกจากหน้า");
});
window.addEventListener("pagehide", () => {
  if (active) {
    const run = active;
    active = null;
    release(run);
    setButtons("idle");
    status.textContent = "พร้อมทดสอบ กดเริ่มบันทึกเพื่อเปิดไมโครโฟน";
  }
});
if (!hosted) {
  model.value = "";
  for (const option of model.options) if (option.value) option.disabled = true;
}
updateModel();
status.textContent = supported
  ? "พร้อมทดสอบ กดเริ่มบันทึกเพื่อเปิดไมโครโฟน"
  : "เบราว์เซอร์นี้ใช้การบันทึกเสียงไม่ได้ ลองเปิดลิงก์ HTTPS ใน Safari หรือ Chrome";
