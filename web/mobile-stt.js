const sessionKey = "vatha.history.session";
const endpoint = "wss://stt-rt.soniox.com/transcribe-websocket";
const finalMarkers = new Set(["<end>", "<fin>"]);

export function hasTranscriptLogin() {
  try {
    const session = JSON.parse(sessionStorage.getItem(sessionKey) || "null");
    return Boolean(session?.access_token && session.expires_at > Date.now() / 1000 + 20);
  } catch {
    return false;
  }
}

async function getKeys(signal) {
  if (!hasTranscriptLogin()) throw new Error("ลงชื่อเข้าใช้ Vatha ก่อนเริ่มถอดเสียง");
  const { access_token } = JSON.parse(sessionStorage.getItem(sessionKey));
  const response = await fetch("/api/mobile-stt-token", {
    method: "POST",
    headers: { Authorization: `Bearer ${access_token}` },
    signal,
  });
  if (response.status === 401) throw new Error("เซสชันหมดอายุ กรุณาลงชื่อเข้าใช้อีกครั้ง");
  if (response.status === 403) throw new Error("บัญชีนี้ยังไม่มีสิทธิ์ทดลอง Soniox");
  if (!response.ok) throw new Error("เชื่อม Soniox ไม่สำเร็จ ลองใหม่หรือเลือกบันทึกเสียงอย่างเดียว");
  return (await response.json()).keys;
}

function openTrack(context, key, model, language, onUpdate) {
  const socket = new WebSocket(endpoint, ["soniox-api-key", key]);
  let node;
  let final = "";
  let done = false;
  let stopping = false;
  let failed = false;
  let flush;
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
    onUpdate({ final, draft });
    if (message.finished) {
      done = true;
      complete(true);
    }
  });

  return {
    ready,
    attach(source, silence) {
      node = new AudioWorkletNode(context, "vatha-mobile-pcm", {
        channelCount: 1, channelCountMode: "explicit",
      });
      node.port.onmessage = ({ data }) => {
        if (data === "finished") { flush?.(); return; }
        if (socket.readyState !== WebSocket.OPEN || failed || done) return;
        if (socket.bufferedAmount > 480_000) {
          fail();
          socket.close();
          return;
        }
        socket.send(data);
      };
      source.connect(node);
      node.connect(silence);
    },
    async finish() {
      if (failed || done) return done;
      if (node) {
        await new Promise(resolve => {
          const timeout = setTimeout(resolve, 450);
          flush = () => { clearTimeout(timeout); resolve(); };
          node.port.postMessage("finish");
        });
      }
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
      node?.disconnect();
      if (socket.readyState < WebSocket.CLOSING) socket.close();
    },
  };
}

export async function startTranscription({ context, sources, silence, model, languages, onUpdate, signal }) {
  if (!context.audioWorklet || !window.AudioWorkletNode) {
    throw new Error("เบราว์เซอร์นี้ยังถอดสดไม่ได้ ลอง Safari หรือ Chrome รุ่นล่าสุด");
  }
  await context.audioWorklet.addModule("/mobile-stt-pcm.js");
  const keys = await getKeys(signal);
  const tracks = keys.map((key, index) => openTrack(context, key, model, languages[index],
    result => onUpdate(index, result)));
  const close = () => tracks.forEach(track => track.close());
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    await Promise.all(tracks.map(track => track.ready));
    signal.throwIfAborted();
    tracks.forEach((track, index) => track.attach(sources[index], silence));
    return { close, finish: () => Promise.all(tracks.map(track => track.finish())) };
  } catch (error) {
    close();
    throw error;
  }
}
