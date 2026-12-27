export async function joinCallChannel(room, signal, onMessage, onDisconnect) {
  const config = await fetch("/history/config", { signal });
  if (!config.ok) throw new Error("โหลดการตั้งค่าสายไม่สำเร็จ");
  const { url, key } = await config.json();
  signal.throwIfAborted();
  const endpoint = new URL("/realtime/v1/websocket", url);
  endpoint.protocol = "wss:";
  endpoint.search = new URLSearchParams({ apikey: key, vsn: "1.0.0" });
  const topic = `realtime:vatha-call:${room}`;
  const socket = new WebSocket(endpoint);
  let serial = 0;
  let joined = false;
  let closed = false;
  let heartbeat;

  function send(event, payload, target = topic) {
    if (socket.readyState !== WebSocket.OPEN) return;
    const ref = String(++serial);
    socket.send(JSON.stringify({ topic: target, event, payload, ref,
      ...(target === topic ? { join_ref: "1" } : {}),
    }));
  }

  function close() {
    closed = true;
    clearInterval(heartbeat);
    signal.removeEventListener("abort", close);
    if (joined) send("phx_leave", {});
    if (socket.readyState < WebSocket.CLOSING) socket.close();
  }

  signal.addEventListener("abort", close, { once: true });
  let limit;
  try {
    await new Promise((resolve, reject) => {
      const failed = () => reject(new Error("เชื่อมระบบรับสายไม่สำเร็จ ลองใหม่อีกครั้ง"));
      limit = setTimeout(failed, 8_000);
      socket.addEventListener("open", () => send("phx_join", { config: {
        private: false, broadcast: { ack: false, self: false }, presence: { enabled: false },
      } }));
      socket.addEventListener("message", ({ data }) => {
        const message = JSON.parse(data);
        if (message.topic !== topic) return;
        if (message.event === "phx_reply" && message.ref === "1") {
          if (message.payload.status !== "ok") { failed(); return; }
          joined = true;
          heartbeat = setInterval(() => send("heartbeat", {}, "phoenix"), 25_000);
          resolve();
        } else if (message.event === "broadcast" && message.payload.event === "signal") {
          onMessage(message.payload.payload);
        } else if (message.event === "phx_close" || message.event === "phx_error") {
          if (joined && !closed) onDisconnect();
          else failed();
        }
      });
      socket.addEventListener("close", () => {
        if (joined && !closed) onDisconnect();
        else failed();
      });
      socket.addEventListener("error", failed);
    });
    return { close, broadcast: payload => send("broadcast", { type: "broadcast", event: "signal", payload }) };
  } catch (error) {
    close();
    throw error;
  } finally {
    clearTimeout(limit);
  }
}
