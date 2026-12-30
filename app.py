"""Local-only capture and transcription for the Vatha Windows proof of concept."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import AsyncExitStack
from io import BytesIO
import logging
from pathlib import Path
import os
import secrets
import threading
import wave

from aiohttp import ClientError, ClientSession, web, WSMsgType
from faster_whisper import WhisperModel
import numpy as np
import psutil
from scipy.signal import resample_poly
import sounddevice as sd

from loopback import checked, ole, process_audio
from cloud_audio import api_key, availability, open_stt, role_play_stream
from meet_transcript import MeetTranscript

ROOT = Path(__file__).resolve().parent
PORT = int(os.environ.get("VATHA_PORT", "38731"))
LOOPBACK_HOST = f"127.0.0.1:{PORT}"
ORIGIN = f"http://{LOOPBACK_HOST}"
NATIVE = {"linkus": "linkus desktop client.exe", "line": "line.exe"}
MODEL = ROOT / "models" / "base"
RATE = 16000
MIC_TEST = "mic-test"
WINDOWS_AUDIO = "windows-audio"
DEVICE_LOCK = threading.Lock()
MIC_MAX_SECONDS = 60
MIC_MAX_BYTES = MIC_MAX_SECONDS * RATE * 2 + 44
CONVERSATION_MAX_SECONDS = 600
LOG = logging.getLogger(__name__)


def targets(mode):
    name = NATIVE[mode]
    matches = {p.pid: p.info["ppid"] for p in psutil.process_iter(["name", "ppid"])
               if (p.info["name"] or "").lower() == name}
    return [pid for pid, parent in matches.items() if parent not in matches]


def audio_devices(refresh=False):
    with DEVICE_LOCK:
        if refresh:
            # PortAudio caches the device list across plug/unplug events.
            sd._terminate()
            sd._initialize()
        apis = sd.query_hostapis()
        devices = sd.query_devices()
        wasapi = next((api for api in apis if "WASAPI" in api["name"]), None)
        if not wasapi:
            return [], None
        inputs = [{"id": i, "name": devices[i]["name"],
                   "rate": int(devices[i]["default_samplerate"]),
                   "default": i == wasapi["default_input_device"]}
                  for i in wasapi["devices"] if devices[i]["max_input_channels"]]
        output_id = wasapi["default_output_device"]
        return inputs, devices[output_id]["name"] if output_id >= 0 else None


def decode_whisper(model, samples, language):
    segments, _ = model.transcribe(
        samples, language=language, beam_size=1, vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 350, "min_speech_duration_ms": 100},
        condition_on_previous_text=False,
    )
    return " ".join(segment.text.strip() for segment in segments).strip()


def capture_microphone(mic, stop, callback, ready):
    checked(ole.CoInitializeEx(None, 0), "Initialize Windows audio thread")
    try:
        rate = mic["rate"]
        with DEVICE_LOCK:
            stream = sd.RawInputStream(device=mic["id"], samplerate=rate, channels=1, dtype="int16",
                                       blocksize=rate // 10, callback=callback)
        try:
            with stream:
                ready()
                stop.wait()
        finally:
            stream.close()
    finally:
        ole.CoUninitialize()


class Session:
    def __init__(self, server, mode, mic, language):
        self.server = server
        self.mode = mode
        self.mic = mic
        self.language = language
        self.stop = threading.Event()
        self.buffers = {track: bytearray() for track in ("agent", "remote")}
        self.levels = {track: 0 for track in self.buffers}
        self.tab = None
        self.loop = asyncio.get_running_loop()
        self.pool = ThreadPoolExecutor(max_workers=2)
        self.queues = {track: asyncio.Queue(maxsize=4) for track in self.buffers}
        self.tasks = []
        self.threads = []
        self.closed = False

    async def status(self, track, state):
        await self.server.publish(type="status", track=track, text=state)

    def audio(self, track, pcm, rate):
        if not self.stop.is_set():
            self.loop.call_soon_threadsafe(self.accept, track, pcm, rate)

    def accept(self, track, pcm, rate):
        if self.stop.is_set():
            return
        if not pcm:
            return
        samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32)
        level = float(np.sqrt(np.mean(np.square(samples / 32768))))
        self.levels[track] = max(level, self.levels[track] * 0.7)
        if self.mode == MIC_TEST:
            return
        if rate != RATE:
            pcm = np.clip(resample_poly(samples, RATE, rate),
                          -32768, 32767).astype("<i2").tobytes()
        buffer = self.buffers[track]
        buffer.extend(pcm)
        size = RATE * 2 * 3
        if len(buffer) >= size:
            block = bytes(buffer[:size])
            del buffer[:size]
            self.enqueue(track, block)

    def enqueue(self, track, pcm):
        samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768
        if not len(samples) or np.max(np.abs(samples)) < 0.002:
            return
        queue = self.queues[track]
        if queue.full():
            queue.get_nowait()
            self.tasks.append(asyncio.create_task(self.status(track, "Transcription fell behind. A chunk was skipped.")))
        queue.put_nowait(samples)

    def decode(self, samples):
        return decode_whisper(self.server.model, samples, self.language)

    async def transcribe(self, track):
        while (samples := await self.queues[track].get()) is not None:
            try:
                text = await self.loop.run_in_executor(self.pool, self.decode, samples)
                if text:
                    await self.server.publish(type="text", track=track, text=text)
            except Exception as error:
                await self.status(track, str(error))

    async def meters(self):
        while not self.stop.is_set():
            await self.server.publish(type="meter", levels=self.levels)
            await asyncio.sleep(0.2)

    def report(self, track, text):
        if not self.stop.is_set():
            asyncio.run_coroutine_threadsafe(self.status(track, text), self.loop)

    def microphone_packet(self, data, _frames, _time, status):
        if status.input_overflow:
            self.report("agent", "Windows ส่งเสียงไมค์มาไม่ครบ · มีเสียงขาดที่อุปกรณ์")
        self.audio("agent", bytes(data), self.mic["rate"])

    def capture_mic(self):
        try:
            capture_microphone(self.mic, self.stop, self.microphone_packet,
                               lambda: self.report("agent", "Microphone ready"))
        except Exception as error:
            self.report("agent", str(error))

    def capture_process(self, pid):
        try:
            system_output = self.mode == WINDOWS_AUDIO
            ready = "Windows output ready" if system_output else f"Application audio ready (PID {pid})"
            process_audio(os.getpid() if system_output else pid, self.stop,
                          lambda pcm: self.audio("remote", pcm, RATE),
                          lambda: self.report("remote", ready), exclude_tree=system_output)
        except Exception as error:
            self.report("remote", str(error))

    def start(self, pid):
        self.tasks = [asyncio.create_task(self.meters())]
        if self.mode != MIC_TEST:
            self.tasks.extend(asyncio.create_task(self.transcribe(t)) for t in self.buffers)
        self.threads = [threading.Thread(target=self.capture_mic, daemon=True)]
        if pid or self.mode == WINDOWS_AUDIO:
            self.threads.append(threading.Thread(target=self.capture_process, args=(pid,), daemon=True))
        for thread in self.threads:
            thread.start()

    async def finish(self):
        if self.closed:
            return
        self.closed = True
        self.stop.set()
        if self.tab:
            await self.tab.close()
        if self.mode != MIC_TEST:
            for track, buffer in self.buffers.items():
                self.enqueue(track, bytes(buffer))
                await self.queues[track].put(None)
        await asyncio.gather(*self.tasks)
        self.pool.shutdown()
        if self.threads:
            await asyncio.to_thread(self.threads[0].join)


class Server:
    def __init__(self):
        self.code = secrets.token_urlsafe(16)
        self.model = None
        self.loading = False
        self.testing_mic = False
        self.session = None
        self.clients = set()
        self.role_play_active = False

    async def publish(self, **event):
        for client in tuple(self.clients):
            try:
                await client.send_json(event)
            except (ConnectionError, RuntimeError):
                self.clients.discard(client)

    async def page(self, _request):
        return web.FileResponse(ROOT / "web" / "index.html")

    async def role_play_page(self, _request):
        return web.FileResponse(ROOT / "web" / "role-play.html")

    async def role_play_script(self, _request):
        return web.FileResponse(ROOT / "web" / "role-play.js", headers={"Content-Type": "text/javascript"})

    async def role_play_worklet(self, _request):
        return web.FileResponse(ROOT / "web" / "role-play-mic.js", headers={"Content-Type": "text/javascript"})

    async def role_play_socket(self, request):
        if self.role_play_active:
            raise web.HTTPConflict()
        self.role_play_active = True
        try:
            return await role_play_stream(request, ORIGIN)
        finally:
            self.role_play_active = False

    async def research_page(self, _request):
        return web.FileResponse(ROOT / "web" / "research.html")

    async def saas_ref_page(self, _request):
        return web.FileResponse(ROOT / "web" / "saas-ref.html")

    async def mobile_ux_research_page(self, _request):
        return web.FileResponse(ROOT / "web" / "mobile-ux.html")

    async def history_page(self, _request):
        return web.FileResponse(ROOT / "web" / "history.html")

    async def history_script(self, _request):
        return web.FileResponse(ROOT / "web" / "history.js", headers={"Content-Type": "text/javascript"})

    async def history_config(self, _request):
        from call_archive import Archive

        return web.json_response(Archive.config())

    async def voice_agent_styles(self, _request):
        return web.FileResponse(ROOT / "web" / "voice-agent.css")

    async def conversation_page(self, _request):
        return web.FileResponse(ROOT / "web" / "conversation.html")

    async def mobile_audio_page(self, _request):
        return web.FileResponse(ROOT / "web" / "mobile-audio.html")

    async def mobile_audio_script(self, _request):
        return web.FileResponse(ROOT / "web" / "mobile-audio.js", headers={"Content-Type": "text/javascript"})

    async def mobile_stt_script(self, _request):
        return web.FileResponse(ROOT / "web" / "mobile-stt.js", headers={"Content-Type": "text/javascript"})

    async def conversation_script(self, _request):
        return web.FileResponse(ROOT / "web" / "conversation.js", headers={"Content-Type": "text/javascript"})

    async def mic_devices(self, _request):
        microphones, _ = audio_devices(refresh=not (self.session or self.loading or self.testing_mic))
        return web.json_response({"microphones": microphones})

    async def conversation_stream(self, request):
        from conversation import PACKET_HEADER, WindowsConversation

        if request.headers.get("Origin") != ORIGIN:
            raise web.HTTPForbidden()
        socket = web.WebSocketResponse(heartbeat=15, max_msg_size=256)
        await socket.prepare(request)
        if self.session or self.loading or self.testing_mic:
            await socket.send_json({"type": "error", "text": "มีการรับเสียงใน Vatha อยู่ · หยุดรอบเดิมก่อน"})
            await socket.close()
            return socket
        self.testing_mic = True
        cloud = request.query.get("engine") == "soniox"
        try:
            microphones, _ = audio_devices()
            selected = next((mic for mic in microphones if str(mic["id"]) == request.query.get("id")
                             and mic["name"] == request.query.get("name")), None)
            if selected is None:
                await socket.send_json({"type": "error", "text": "ไม่พบไมค์ที่เลือก · ค้นหาไมค์ใหม่"})
                return socket

            async with AsyncExitStack() as stack:
                tracks = []
                if cloud:
                    key = api_key("SONIOX_API_KEY")
                    if not key:
                        await socket.send_json({"type": "error", "text": "ตั้ง SONIOX_API_KEY ก่อนเริ่มถอดเสียง"})
                        return socket
                    languages = ["en" if request.query.get(name) == "en-US" else "th"
                                 for name in ("language", "output_language")]
                    client = await stack.enter_async_context(ClientSession())
                    async with asyncio.timeout(15):
                        tracks = await open_stt(stack, client, socket, key, languages)
                    if socket.closed:
                        return socket
                conversation = WindowsConversation(selected, capture_microphone)

                async def send():
                    while (message := await conversation.messages.get()) is not None:
                        if isinstance(message, bytes):
                            await socket.send_bytes(message)
                            if tracks:
                                track, _ = PACKET_HEADER.unpack_from(message)
                                await tracks[track].audio(message[PACKET_HEADER.size:])
                        else:
                            await socket.send_json(message)
                            if tracks and message["type"] in ("turn_start", "turn_end"):
                                await tracks[message["track"]].boundary(message)

                sender = asyncio.create_task(send())
                receive = asyncio.create_task(socket.receive())
                failed = asyncio.create_task(conversation.failed.wait())
                transcribers = [asyncio.create_task(track.receive()) for track in tracks]
                keepalives = [asyncio.create_task(track.keepalive()) for track in tracks]
                tasks = [sender, receive, failed, *transcribers, *keepalives]
                try:
                    conversation.start()
                    done, _ = await asyncio.wait(tasks, timeout=CONVERSATION_MAX_SECONDS,
                                                 return_when=asyncio.FIRST_COMPLETED)
                    for task in done:
                        task.result()
                    await conversation.finish()
                    conversation.messages.put_nowait(None)
                    await sender
                    for track in tracks:
                        await track.end()
                    if transcribers:
                        await asyncio.wait_for(asyncio.gather(*transcribers), timeout=10)
                    await socket.send_json({"type": "done"})
                finally:
                    for task in tasks:
                        task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)
                    if not conversation.stop.is_set():
                        await conversation.finish()
        except ConnectionError:
            pass
        except (ClientError, TimeoutError, RuntimeError) as error:
            if not socket.closed:
                message = ("Soniox ถอดเสียงไม่ครบ · ตรวจเครดิต สิทธิ์ของ API key และการเชื่อมต่อ"
                           if cloud else "การรับเสียง Windows หยุดก่อนจบรอบ")
                LOG.warning("Conversation stream stopped: %s", type(error).__name__)
                await socket.send_json({"type": "error", "text": message})
        except Exception:
            LOG.error("Windows conversation stream failed")
            if not socket.closed:
                await socket.send_json({"type": "error", "text": "เปิดการรับเสียง Windows ไม่สำเร็จ"})
        finally:
            self.testing_mic = False
            await socket.close()
        return socket

    async def mic_stream(self, request):
        from web_mic import BrowserMicSession, MicSocket

        if request.headers.get("Origin") != ORIGIN:
            raise web.HTTPForbidden()
        socket = web.WebSocketResponse(heartbeat=15, max_msg_size=4096)
        await socket.prepare(request)
        session = None
        bridge = None
        forward = None
        reserved = False
        try:
            device_id = request.query.get("id")
            device_name = request.query.get("name")
            microphones, _ = audio_devices()
            mic = next((d for d in microphones if str(d["id"]) == device_id and d["name"] == device_name), None)
            if not mic:
                await socket.send_json({"type": "error", "text": "ไม่พบไมค์ที่เลือก · กดค้นหาไมค์ใหม่"})
            elif self.session or self.loading or self.testing_mic:
                await socket.send_json({"type": "error", "text": "มีการถอดเสียงใน Vatha อยู่ · หยุดรอบเดิมก่อน"})
            else:
                self.testing_mic = reserved = True
                await self.load_model()
                await socket.send_json({"type": "ready"})
                start = await socket.receive(timeout=25)
                if start.type == WSMsgType.TEXT and start.data == "start":
                    bridge = MicSocket(socket, self.model)
                    session = BrowserMicSession(bridge, mic, "th")
                    forward = asyncio.create_task(bridge.forward())
                    session.start(None)
                    try:
                        await socket.receive(timeout=MIC_MAX_SECONDS)
                    except asyncio.TimeoutError:
                        pass
                    await session.finish()
                    await bridge.publish(type="done", **session.result())
        except asyncio.TimeoutError:
            pass
        except ConnectionError:
            pass
        except Exception:
            LOG.exception("Local live microphone test failed")
            if not socket.closed:
                await socket.send_json({"type": "error", "text": "เปิดไมค์หรือถอดเสียงสดไม่สำเร็จ"})
        finally:
            try:
                if session and not session.closed:
                    await session.finish()
                if forward:
                    bridge.messages.put_nowait(None)
                    await forward
            finally:
                if reserved:
                    self.testing_mic = False
                await socket.close()
        return socket

    async def load_model(self):
        if self.model is None:
            self.loading = True
            try:
                self.model = await asyncio.to_thread(WhisperModel, str(MODEL), device="cpu",
                                                     compute_type="int8", cpu_threads=3, num_workers=2)
            finally:
                self.loading = False

    async def whisper_mic(self, request):
        if request.headers.get("Origin") != ORIGIN:
            raise web.HTTPForbidden()
        if request.content_type != "audio/wav":
            raise web.HTTPUnsupportedMediaType(text="ต้องใช้ไฟล์ WAV จากหน้าทดสอบ")
        # Increase the body limit only for the bounded microphone WAV upload.
        data = await request.clone(client_max_size=MIC_MAX_BYTES + 1).read()
        try:
            with wave.open(BytesIO(data), "rb") as audio:
                frames = audio.getnframes()
                if ((audio.getnchannels(), audio.getsampwidth(), audio.getframerate()) != (1, 2, RATE)
                        or not 0 < frames <= MIC_MAX_SECONDS * RATE):
                    raise ValueError()
                pcm = audio.readframes(frames)
                if len(pcm) != frames * 2:
                    raise ValueError()
        except (EOFError, ValueError, wave.Error) as error:
            raise web.HTTPBadRequest(text="เสียงทดสอบต้องเป็น WAV โมโน 16 kHz ความยาวไม่เกิน 60 วินาที") from error
        if self.session or self.loading or self.testing_mic:
            raise web.HTTPConflict(text="รอให้การถอดเสียงอื่นใน Vatha เสร็จ แล้วลองอีกครั้ง")
        self.testing_mic = True
        try:
            await self.load_model()
            samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768
            text = await asyncio.to_thread(decode_whisper, self.model, samples, "th")
        except Exception as error:
            LOG.exception("Local Whisper microphone test failed")
            raise web.HTTPInternalServerError(text="Whisper ถอดเสียงไม่สำเร็จ ลองอีกครั้งจากเสียงรอบเดิม") from error
        finally:
            self.testing_mic = False
        return web.json_response({"text": text})

    async def devices(self, _request):
        inputs, playback = audio_devices(refresh=not self.session and not self.loading)
        return web.json_response({"microphones": inputs, "playback": playback, "code": self.code})

    async def events(self, request):
        if request.headers.get("Origin") != ORIGIN:
            raise web.HTTPForbidden()
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        self.clients.add(ws)
        try:
            async for _ in ws:
                pass
        finally:
            self.clients.discard(ws)
            if not self.clients and self.session:
                await self.stop_session(request)
        return ws

    async def begin(self, request):
        if request.headers.get("Origin") != ORIGIN:
            raise web.HTTPForbidden()
        if self.session or self.loading or self.testing_mic:
            raise web.HTTPConflict(text="Stop the current session first.")
        data = await request.json()
        mode, language = data.get("mode"), data.get("language")
        if mode not in (*NATIVE, "meet", MIC_TEST) or language not in ("th", "en"):
            raise web.HTTPBadRequest(text="Choose a source and language.")
        inputs, _ = audio_devices()
        mic = next((d for d in inputs if d["id"] == data.get("mic")
                    and d["name"] == data.get("micName")), None)
        if not mic:
            raise web.HTTPBadRequest(text="Select an available WASAPI microphone.")
        pids = targets(mode) if mode in NATIVE else []
        if mode in NATIVE and len(pids) != 1:
            raise web.HTTPBadRequest(text=f"Expected one {mode} process tree, found {len(pids)}. Open the desktop app and retry.")
        if mode != MIC_TEST:
            await self.load_model()
        if not self.clients:
            raise web.HTTPConflict(text="Open the local transcript page first.")
        self.session = Session(self, mode, mic, language)
        self.session.start(pids[0] if pids else None)
        return web.json_response({"ok": True})

    async def stop_session(self, request):
        if request.method == "POST" and request.headers.get("Origin") != ORIGIN:
            raise web.HTTPForbidden()
        session = self.session
        if session and not session.closed:
            await session.finish()
            self.session = None
        return web.json_response({"ok": True})

    async def tab(self, request):
        session = self.session
        protocols = request.headers.get("Sec-WebSocket-Protocol", "").split(",")
        if not any(secrets.compare_digest(p.strip(), self.code) for p in protocols):
            raise web.HTTPForbidden()
        if not session or session.mode != "meet" or session.tab:
            raise web.HTTPConflict()
        ws = web.WebSocketResponse(protocols=[self.code], max_msg_size=64000, heartbeat=15)
        await ws.prepare(request)
        session.tab = ws
        try:
            await session.status("remote", "Selected Meet tab connected")
            async for msg in ws:
                if msg.type == WSMsgType.BINARY and len(msg.data) % 2 == 0 and len(msg.data) <= 64000:
                    session.accept("remote", msg.data, RATE)
        finally:
            session.tab = None
            if not session.stop.is_set():
                await session.status("remote", "Meet tab disconnected")
        return ws


@web.middleware
async def loopback_only(request, handler):
    if request.host != LOOPBACK_HOST:
        raise web.HTTPForbidden()
    response = await handler(request)
    response.headers["Cache-Control"] = "no-store"
    return response


if __name__ == "__main__":
    if not (MODEL / "model.bin").exists():
        raise SystemExit("The local model is missing. Run setup.ps1 first.")
    server = Server()
    app = web.Application(middlewares=[loopback_only], client_max_size=8192)
    app.add_routes([web.get("/", server.page),
                    web.get("/role-play", server.role_play_page),
                    web.get("/role-play.js", server.role_play_script),
                    web.get("/role-play-mic.js", server.role_play_worklet),
                    web.get("/role-play/stream", server.role_play_socket),
                    web.get("/cloud-audio/status", availability),
                    web.get("/research", server.page),
                    web.get("/research/model", server.research_page),
                    web.get("/research/saas-ref", server.saas_ref_page),
                    web.get("/research/mobile-ux", server.mobile_ux_research_page),
                    web.get("/history", server.history_page),
                    web.get("/history.js", server.history_script),
                    web.get("/history/config", server.history_config),
                    web.get("/voice-agent.css", server.voice_agent_styles),
                    web.get("/conversation", server.conversation_page),
                    web.get("/mobile-audio", server.mobile_audio_page),
                    web.get("/mobile-audio.js", server.mobile_audio_script),
                    web.get("/mobile-stt.js", server.mobile_stt_script),
                    web.get("/conversation.js", server.conversation_script),
                    web.get("/conversation/stream", server.conversation_stream),
                    web.post("/mic/whisper", server.whisper_mic),
                    web.get("/mic/devices", server.mic_devices), web.get("/mic/stream", server.mic_stream),
                    web.get("/devices", server.devices),
                    web.get("/events", server.events), web.get("/tab", server.tab),
                    web.post("/start", server.begin), web.post("/stop", server.stop_session)])
    app.add_routes(MeetTranscript(ORIGIN, ROOT / "web").routes())
    web.run_app(app, host="127.0.0.1", port=PORT, access_log=None)
