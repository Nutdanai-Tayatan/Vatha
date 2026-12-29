const sessionKey = "vatha.history.session";
const endpoint = "wss://stt-rt.soniox.com/transcribe-websocket";
const finalMarkers = new Set(["<end>", "<fin>"]);

export function transcriptAccessToken() {
  try {
    const session = JSON.parse(sessionStorage.getItem(sessionKey) || "null");
    return session?.expires_at > Date.now() / 1000 + 20 ? session.access_token : null;
  } catch {
    return null;
  }
}

export const hasTranscriptLogin = () => Boolean(transcriptAccessToken());

async function getKeys(signal) {
  const accessToken = transcriptAccessToken();
  if (!accessToken) throw new Error("ลงชื่อเข้าใช้ Vatha ก่อนเริ่มถอดเสียง");
  const response = await fetch("/api/mobile-stt-token", {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}` },
    signal,
  });
  if (response.status === 401) throw new Error("เซสชันหมดอายุ กรุณาลงชื่อเข้าใช้อีกครั้ง");
  if (response.status === 403) throw new Error("บัญชีนี้ยังไม่มีสิทธิ์ทดลอง Soniox");
  if (!response.ok) throw new Error("เชื่อม Soniox ไม่สำเร็จ ลองใหม่อีกครั้ง");
  return (await response.json()).keys;
}

function captureAudio(context, source, silence) {
  const node = new AudioWorkletNode(context, "vatha-mobile-pcm", { channelCount: 1, channelCountMode: "explicit" });
  // Hold the opening seconds while the temporary key and WebSocket are still loading.
  const pending = [];
  let pendingBytes = 0;
  let truncated = false;
  let send;
  let flushed;
  node.port.onmessage = ({ data }) => {
    if (data === "finished") { flushed?.(); return; }
    if (send) { send(data); return; }
    pending.push(data);
    pendingBytes += data.byteLength;
    while (pendingBytes > 380_000) {
      pendingBytes -= pending.shift().byteLength;
      truncated = true;
    }
  };
  source.connect(node);
  node.connect(silence);
  return {
    get truncated() { return truncated; },
    streamTo(consume) {
      send = consume;
      pending.splice(0).forEach(consume);
    },
    flush() {
      return new Promise(resolve => {
        const timeout = setTimeout(resolve, 450);
        flushed = () => { clearTimeout(timeout); resolve(); };
        node.port.postMessage("finish");
      });
    },
    close() {
      source.disconnect(node);
      node.disconnect();
      node.port.close();
    },
  };
}

function openTrack(context, capture, key, model, language, onUpdate) {
  const socket = new WebSocket(endpoint, ["soniox-api-key", key]);
  let final = "";
  let done = false;
  let stopping = false;
  let failed = false;
  let complete;
  const finished = new Promise(resolve => { complete = resolve; });
  const fail = () => {
    if (done || failed) return;
    failed = true;
    onUpdate({ final, draft: "", error: "การถอดเสียงขาดช่วง" });
    complete(false);
  };
  const ready = new Promise((resolve, reject) => {
    const limit = setTimeout(() => reject(new Error("Soniox เชื่อมต่อไม่ทัน ลองเริ่มใหม่")), 8_000);
    socket.onopen = () => {
      clearTimeout(limit);
      socket.send(JSON.stringify({
        model, audio_format: "pcm_s16le", sample_rate: context.sampleRate, num_channels: 1,
        language_hints: [language], enable_endpoint_detection: true,
      }));
      resolve();
    };
    socket.addEventListener("close", () => {
      clearTimeout(limit);
      reject(new Error("Soniox ปิดการเชื่อมต่อ ลองเริ่มใหม่"));
      fail();
    });
    socket.addEventListener("error", () => {
      clearTimeout(limit);
      reject(new Error("เชื่อมต่อ Soniox ไม่สำเร็จ"));
      fail();
    });
  });

  socket.addEventListener("message", ({ data }) => {
    if (failed || done) return;
    const message = JSON.parse(data);
    if (message.error_code) {
      fail();
      socket.close();
      return;
    }
    let draft = "";
    for (const token of message.tokens ?? []) {
      if (finalMarkers.has(token.text)) continue;
      if (token.is_final) final += token.text;
      else draft += token.text;
    }
    onUpdate({ final, draft, error: capture.truncated ? "ถอดเสียงช่วงเริ่มต้นได้บางส่วน" : "" });
    if (message.finished) {
      done = true;
      complete(true);
    }
  });

  return {
    ready,
    attach() {
      capture.streamTo(data => {
        if (socket.readyState !== WebSocket.OPEN || failed || done) return;
        if (socket.bufferedAmount > 480_000) {
          fail();
          socket.close();
          return;
        }
        socket.send(data);
      });
    },
    async finish() {
      if (failed || done) return done;
      await capture.flush();
      if (socket.readyState !== WebSocket.OPEN) return false;
      if (!stopping) {
        stopping = true;
        socket.send("");
      }
      let timeout;
      const result = await Promise.race([finished, new Promise(resolve => {
        timeout = setTimeout(() => resolve(false), 4_500);
      })]);
      clearTimeout(timeout);
      if (!result) fail();
      return result;
    },
    close() {
      if (socket.readyState < WebSocket.CLOSING) socket.close();
    },
  };
}

export async function startTranscription({ context, sources, silence, model, languages, onUpdate, signal }) {
  if (!context.audioWorklet || !window.AudioWorkletNode) {
    throw new Error("เบราว์เซอร์นี้ยังถอดสดไม่ได้ ลอง Safari หรือ Chrome รุ่นล่าสุด");
  }
  await context.audioWorklet.addModule("/mobile-stt-pcm.js");
  signal.throwIfAborted();
  const captures = [];
  const tracks = [];
  const close = () => {
    signal.removeEventListener("abort", close);
    tracks.splice(0).forEach(track => track.close());
    captures.splice(0).forEach(capture => capture.close());
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    for (const source of sources) captures.push(captureAudio(context, source, silence));
    const keys = await getKeys(signal);
    signal.throwIfAborted();
    if (keys?.length !== sources.length) throw new Error("Soniox ยังเชื่อมเสียงได้ไม่ครบทั้งสองฝั่ง");
    for (const [index, key] of keys.entries()) {
      tracks.push(openTrack(context, captures[index], key, model, languages[index], result => onUpdate(index, result)));
    }
    await Promise.all(tracks.map(track => track.ready));
    signal.throwIfAborted();
    tracks.forEach(track => track.attach());
    return { close, finish: () => Promise.all(tracks.map(track => track.finish())) };
  } catch (error) {
    close();
    throw error;
  }
}
