const connect = document.querySelector("#meet-connect");
const connection = document.querySelector("#meet-connection");
const lookup = document.querySelector("#meet-lookup");
const fetchButton = document.querySelector("#meet-fetch");
const result = document.querySelector("#meet-result");
const transcript = document.querySelector("#meet-transcript");
const entries = document.querySelector("#meet-entries");
const clock = new Intl.DateTimeFormat("th-TH", { timeStyle: "medium" });
const connectionMessages = {
  declined: "Google ยังไม่ได้รับอนุญาตให้ Vatha อ่านบทถอด",
  expired: "คำขอเชื่อมบัญชีหมดอายุ กรุณากดเชื่อมบัญชีอีกครั้ง",
  failed: "เชื่อมบัญชีหรือทดสอบ Meet API ไม่สำเร็จ กรุณาลองอีกครั้ง",
  unavailable: "เครื่องนี้ยังไม่มีการตั้งค่าบัญชี Google สำหรับชุดทดสอบ",
};
const lookupMessages = {
  not_visible: "บัญชีนี้ยังไม่เห็นประวัติห้องนี้ ตรวจลิงก์และใช้บัญชีที่มีสิทธิ์เข้าถึงการประชุม",
  no_transcript: "พบห้องประชุมแล้ว แต่ Google Meet ยังไม่มีบทถอดของรอบล่าสุด ตรวจว่าได้เปิดถอดเสียงใน Meet และจบการประชุมแล้ว",
  processing: "Google Meet กำลังประมวลผลบทถอด ลองดึงใหม่หลังจบประชุม",
};

async function updateConnection() {
  const url = new URL(location.href);
  const notice = url.searchParams.get("connection");
  if (notice) history.replaceState(null, "", url.pathname);
  try {
    const response = await fetch("/meet-transcript/status", { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error();
    const { configured, connected } = await response.json();
    connect.disabled = !configured;
    connect.textContent = connected ? "เชื่อมบัญชี Google อีกครั้ง" : "เชื่อมบัญชี Google";
    fetchButton.disabled = !connected;
    connection.textContent = connectionMessages[notice] ?? (
      connected ? "เชื่อมบัญชีแล้ว · Meet REST API ตอบสำเร็จ" :
        configured ? "เชื่อมบัญชี Google เพื่อดึงบทถอด" : connectionMessages.unavailable
    );
  } catch {
    connection.textContent = "ตรวจการเชื่อมต่อไม่ได้ ลองโหลดหน้านี้ใหม่";
  }
}

lookup.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (fetchButton.disabled) return;
  fetchButton.disabled = true;
  transcript.hidden = true;
  entries.replaceChildren();
  result.textContent = "กำลังดึงบทถอดจาก Google Meet…";
  let connected = true;
  try {
    const response = await fetch("/meet-transcript/lookup", {
      method: "POST",
      body: new URLSearchParams(new FormData(lookup)),
      signal: AbortSignal.timeout(45000),
    });
    const data = await response.json();
    if (!response.ok) {
      result.textContent = data.error || "ดึงบทถอดไม่สำเร็จ ลองอีกครั้ง";
      if (response.status === 401) {
        connected = false;
        await updateConnection();
      }
      return;
    }
    if (data.state !== "ready") {
      result.textContent = lookupMessages[data.state] || "ดึงบทถอดไม่สำเร็จ ลองอีกครั้ง";
      return;
    }
    result.textContent = data.entries.length
      ? `พบ ${data.entries.length} ช่วงคำพูด จาก ${data.speakerCount} ผู้พูด`
      : "Google Meet ส่งบทถอดกลับมาแล้ว แต่ยังไม่มีข้อความ";
    for (const entry of data.entries) {
      const item = document.createElement("li");
      const speaker = document.createElement("strong");
      speaker.textContent = entry.participant;
      item.append(clock.format(new Date(entry.at)) + " · ", speaker, " · " + entry.text);
      entries.append(item);
    }
    transcript.hidden = !data.entries.length;
  } catch {
    result.textContent = "ดึงบทถอดไม่สำเร็จ ลองอีกครั้ง";
  } finally {
    fetchButton.disabled = !connected;
  }
});

updateConnection();
