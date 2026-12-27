"""Server-side providers for the local Vatha test pages."""
import asyncio
from base64 import b64encode
from collections import deque
from contextlib import suppress
import json
import os
from pathlib import Path

from aiohttp import ClientError, ClientSession, WSMsgType, web


KEYS_FILE = Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "Vatha" / "cloud-keys.json"
KEY_NAMES = {"soniox": "SONIOX_API_KEY", "gemini": "GEMINI_API_KEY"}
SONIOX_STT = "wss://stt-rt.soniox.com/transcribe-websocket"
OMNIO = "wss://interactions-rt.soniox.com/v1/interactions-websocket"
GEMINI = ("wss://generativelanguage.googleapis.com/ws/"
          "google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent")
OMNIO_ERRORS = {
    "invalid_request": "Soniox ปฏิเสธการตั้งค่าเซสชัน Role Play ของ Vatha",
    "unauthenticated": "Soniox ไม่รับ API key ที่ตั้งไว้",
    "permission_denied": "API key ของ Soniox ต้องมีสิทธิ์ Interactions → Write",
    "limit_exceeded": "Soniox ถึงขีดจำกัดการใช้งาน · ตรวจ Limits ใน Console",
}
SCENARIOS = {
    "new": "สนใจบริการ แต่มีเวลาไม่เกินห้านาทีและยังไม่แน่ใจว่าต้องการอะไร",
    "price": "ได้ใบเสนอราคาจากอีกเจ้า และอยากรู้ว่าทำไมข้อเสนอนี้จึงแพงกว่า",
    "follow-up": "อ่านข้อเสนอแล้ว แต่ต้องปรึกษาทีมและยังตอบวันตัดสินใจไม่ได้",
}


def saved_keys():
    try:
        keys = json.loads(KEYS_FILE.read_text(encoding="utf-8-sig"))
    except (FileNotFoundError, ValueError):
        return {}
    return keys if isinstance(keys, dict) else {}


def api_key(name):
    if key := os.environ.get(name, "").strip():
        return key
    try:
        key = saved_keys().get(name)
    except OSError:
        return ""
    return key.strip() if isinstance(key, str) else ""


async def availability(_request):
    return web.json_response({
        "soniox": bool(api_key("SONIOX_API_KEY")),
        "gemini": bool(api_key("GEMINI_API_KEY")),
    })


class SonioxTrack:
    """Associate finalized Soniox turn tokens with Vatha's local turn IDs."""
    def __init__(self, upstream, downstream, track):
        self.upstream = upstream
        self.downstream = downstream
        self.track = track
        self.turns = deque()
        self.final = ""
        self.closed_by_vatha = False

    async def audio(self, pcm):
        await self.upstream.send_bytes(pcm)

    async def boundary(self, event):
        if event["type"] == "turn_start":
            self.turns.append(event["id"])
        elif event["type"] == "turn_end":
            await self.upstream.send_json({"type": "finalize"})

    async def end(self):
        self.closed_by_vatha = True
        await self.upstream.send_str("")

    async def receive(self):
        async for message in self.upstream:
            if message.type != WSMsgType.TEXT:
                continue
            data = message.json()
            if data.get("error_code") is not None:
                raise RuntimeError("Soniox STT rejected the stream")
            draft = ""
            dirty = False
            for token in data.get("tokens", ()):
                if not self.turns:
                    break
                text = token.get("text", "")
                if text == "<fin>":
                    await self.emit("", done=True)
                    self.turns.popleft()
                    self.final = draft = ""
                    dirty = False
                elif token.get("is_final"):
                    self.final += text
                    dirty = True
                else:
                    draft += text
                    dirty = True
            if dirty and self.turns:
                await self.emit(draft)
            if data.get("finished"):
                if self.closed_by_vatha and not self.turns:
                    return
                break
        raise RuntimeError("Soniox STT disconnected before finalizing")

    async def emit(self, draft, done=False):
        await self.downstream.send_json({
            "type": "transcript", "track": self.track, "id": self.turns[0],
            "text": self.final, "draft": draft, "done": done,
        })

    async def keepalive(self):
        while True:
            await asyncio.sleep(5)
            if self.closed_by_vatha:
                return
            await self.upstream.send_json({"type": "keepalive"})


async def open_stt(stack, client, browser, key, languages):
    tracks = []
    for track, language in enumerate(languages):
        upstream = await stack.enter_async_context(client.ws_connect(
            SONIOX_STT, headers={"Authorization": f"Bearer {key}"}, heartbeat=15))
        await upstream.send_json({
            "model": "stt-rt-v6", "audio_format": "pcm_s16le", "num_channels": 1,
            "sample_rate": 16000, "language_hints": [language, "en" if language == "th" else "th"],
            "enable_endpoint_detection": False,
        })
        tracks.append(SonioxTrack(upstream, browser, track))
    return tracks


def role_instructions(scenario):
    return (
        "คุณแสดงบทลูกค้าจำลองสำหรับฝึกพนักงานก่อนคุยสายจริง "
        f"สถานการณ์: {SCENARIOS[scenario]} "
        "พูดภาษาไทยตามธรรมชาติ ตอบสั้นเหมือนคุยโทรศัพท์ รักษาบทลูกค้าไว้ตลอด "
        "ค่อยเปิดเผยความต้องการเมื่อพนักงานถาม อย่าพูดแทนพนักงานหรือให้คะแนนระหว่างบทสนทนา "
        "หากพนักงานทักทาย ให้ตอบในบทลูกค้าและปล่อยให้พนักงานนำการสนทนา"
    )


def role_setup(provider, scenario):
    instructions = role_instructions(scenario)
    if provider == "gemini":
        return {"setup": {
            "model": "models/gemini-live-1",
            "systemInstruction": {"parts": [{"text": instructions}]},
            "generationConfig": {
                "responseModalities": ["AUDIO"],
                "thinkingConfig": {"thinkingLevel": "MINIMAL"},
                "speechConfig": {"languageCode": "th",
                                 "voiceConfig": {"prebuiltVoiceConfig": {"voiceName": "Aoede"}}},
            },
            "inputAudioTranscription": {}, "outputAudioTranscription": {},
        }}
    return {
        "type": "create", "model": "omnio-v1", "voice": "Emma", "instructions": instructions,
        "initial_language": "th", "language_hints": ["th", "en"],
        "opening": {"mode": "user"}, "max_duration_ms": 600000,
        "input_audio_format": "pcm_s16le", "input_sample_rate": 16000, "input_num_channels": 1,
        "output_audio_format": "pcm_s16le", "output_sample_rate": 24000,
    }


async def role_play_stream(request, origin):
    if request.headers.get("Origin") != origin:
        raise web.HTTPForbidden()
    provider, scenario = request.query.get("provider"), request.query.get("scenario")
    if provider not in ("gemini", "omnio") or scenario not in SCENARIOS:
        raise web.HTTPBadRequest()
    socket = web.WebSocketResponse(heartbeat=15, max_msg_size=16384)
    await socket.prepare(request)
    key = api_key("GEMINI_API_KEY" if provider == "gemini" else "SONIOX_API_KEY")
    if not key:
        await socket.send_json({"type": "error", "text": "ยังไม่ได้ตั้ง API key ของโมเดลที่เลือก"})
        await socket.close()
        return socket
    try:
        async with ClientSession() as client:
            endpoint = GEMINI if provider == "gemini" else OMNIO
            options = ({"params": {"key": key}} if provider == "gemini"
                       else {"headers": {"Authorization": f"Bearer {key}"}})
            async with asyncio.timeout(15):
                upstream = await client.ws_connect(endpoint, heartbeat=15, **options)
            async with upstream:
                await upstream.send_json(role_setup(provider, scenario))
                await run_role_play(socket, upstream, provider)
    except (ClientError, TimeoutError, RuntimeError, ValueError):
        with suppress(ConnectionError):
            await socket.send_json({
                "type": "error",
                "text": "ผู้ให้บริการปิดการเชื่อมต่อหรือเริ่มรอบไม่สำเร็จ · ตรวจ API key, สิทธิ์และโควตา",
            })
    finally:
        await socket.close()
    return socket


async def run_role_play(socket, upstream, provider):
    ready = asyncio.Event()

    async def send():
        async for message in socket:
            if not ready.is_set():
                continue
            if message.type == WSMsgType.BINARY and len(message.data) % 2 == 0:
                if provider == "gemini":
                    await upstream.send_json({"realtimeInput": {"audio": {
                        "mimeType": "audio/pcm;rate=16000", "data": b64encode(message.data).decode("ascii"),
                    }}})
                else:
                    await upstream.send_bytes(message.data)
            elif message.type == WSMsgType.TEXT and provider == "omnio":
                packet = message.json()
                if (isinstance(packet, dict) and packet.get("type") == "position"
                        and type(packet.get("output_index")) is int
                        and type(packet.get("played_s")) in (int, float)
                        and 0 <= packet["played_s"] <= 600
                        and type(packet.get("done")) is bool):
                    await upstream.send_json(packet)

    async def receive():
        async for message in upstream:
            if message.type not in (WSMsgType.TEXT, WSMsgType.BINARY):
                continue
            packet = message.json()
            kind = packet.get("type")
            if provider == "omnio" and kind == "error":
                error = packet.get("error_type")
                await socket.send_json({
                    "type": "error",
                    "text": OMNIO_ERRORS.get(error, "Soniox แจ้งข้อผิดพลาดระหว่างเปิดหรือซ้อมสาย"),
                })
                return
            if kind == "error" or "error" in packet:
                raise RuntimeError("Upstream voice error")
            if provider == "gemini" or kind in (
                "interaction_ready", "interaction_ended", "user_hearing", "user_input",
                "agent_output_start", "agent_output_text", "agent_output_audio", "agent_output_end",
                "agent_output_cancel", "agent_output_heard",
            ):
                await socket.send_json(packet)
            if "setupComplete" in packet or kind == "interaction_ready":
                ready.set()
            if kind == "interaction_ended" or "goAway" in packet:
                return
        if not socket.closed:
            raise RuntimeError("Upstream voice disconnected")

    sender, receiver = asyncio.create_task(send()), asyncio.create_task(receive())
    try:
        done, _ = await asyncio.wait((sender, receiver), timeout=600,
                                     return_when=asyncio.FIRST_COMPLETED)
        if not done:
            await socket.send_json({"type": "session_limit"})
        for task in done:
            task.result()
    finally:
        sender.cancel()
        receiver.cancel()
        await asyncio.gather(sender, receiver, return_exceptions=True)


if __name__ == "__main__":
    import argparse
    from getpass import getpass, GetPassWarning
    from tempfile import NamedTemporaryFile
    import warnings

    parser = argparse.ArgumentParser(description="Set a cloud API key for local Vatha.")
    parser.add_argument("provider", choices=KEY_NAMES)
    args = parser.parse_args()
    name = KEY_NAMES[args.provider]
    with warnings.catch_warnings():
        warnings.simplefilter("error", GetPassWarning)
        try:
            key = getpass(f"Paste {name}: ").strip()
        except GetPassWarning:
            parser.exit(1, "Open an interactive PowerShell window to enter the key securely.\n")
    if not key or any(character.isspace() for character in key):
        parser.error("Enter one API key without spaces.")
    keys = saved_keys()
    keys[name] = key
    KEYS_FILE.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=KEYS_FILE.parent, delete=False) as stream:
        json.dump(keys, stream)
        temporary = Path(stream.name)
    try:
        temporary.replace(KEYS_FILE)
    finally:
        temporary.unlink(missing_ok=True)
    print(f"{name} saved for local Vatha. Refresh the test page.")
