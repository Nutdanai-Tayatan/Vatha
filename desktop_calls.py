"""Capture complete time-aligned audio while streaming speech turns to Soniox."""
import asyncio
from contextlib import AsyncExitStack
from datetime import datetime, timezone
import json
import logging
import shutil
from subprocess import CREATE_NO_WINDOW
from time import perf_counter_ns
from uuid import uuid4
import wave

from aiohttp import ClientError, ClientSession

from app import capture_microphone
from call_archive import PENDING, TRACK_FILES
from cloud_audio import api_key, open_stt
from conversation import PACKET_HEADER, RATE, SAMPLE_NS, WindowsConversation


LOG = logging.getLogger("vatha.desktop.calls")
MAX_SECONDS = 3600
UI_TRACKS = ("agent", "remote")
TRACKS = ("mic", "windows")
SILENCE = bytes(RATE * 2)


class Recordings:
    def __init__(self, directory):
        self.files = []
        self.frames = [0, 0]
        self.payload_frames = [0, 0]
        try:
            for name in TRACKS:
                output = wave.open(str(directory / f"{name}.wav"), "wb")
                self.files.append(output)
                output.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        except BaseException:
            self.close()
            raise

    def write(self, track, pcm, offset_ns):
        frame = round(offset_ns / SAMPLE_NS)
        existing = self.frames[track]
        if abs(frame - existing) < RATE // 200:
            frame = existing
        self.pad(track, frame)
        pcm = pcm[2 * max(0, existing - frame):]
        limit = RATE * (MAX_SECONDS + 5) - self.frames[track]
        pcm = pcm[:2 * max(0, limit)]
        self.files[track].writeframesraw(pcm)
        count = len(pcm) // 2
        self.frames[track] += count
        self.payload_frames[track] += count

    def pad(self, track, target):
        gap = min(target, RATE * (MAX_SECONDS + 5)) - self.frames[track]
        while gap > 0:
            frames = min(RATE, gap)
            self.files[track].writeframesraw(SILENCE[:frames * 2])
            self.frames[track] += frames
            gap -= frames

    def close(self):
        for output in self.files:
            output.close()


async def encode_tracks(encoder, directory):
    async def encode(name, output):
        process = await asyncio.create_subprocess_exec(
            encoder, "-nostdin", "-v", "error", "-y", "-i", str(directory / f"{name}.wav"),
            "-c:a", "libopus", "-b:a", "32k", str(directory / output),
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
            creationflags=CREATE_NO_WINDOW,
        )
        if await process.wait():
            raise RuntimeError("บีบอัดเสียงไม่สำเร็จ · ไฟล์ต้นฉบับยังอยู่ในเครื่อง")

    await asyncio.gather(*(encode(name, output) for name, output in zip(TRACKS, TRACK_FILES)))
    for name in TRACKS:
        (directory / f"{name}.wav").unlink()


class DesktopCall:
    def __init__(self, device, session, publish):
        self.key = api_key("SONIOX_API_KEY")
        if not self.key:
            raise RuntimeError("ตั้ง SONIOX_API_KEY ก่อนเริ่มถอดเสียง")
        self.encoder = shutil.which("ffmpeg")
        if not self.encoder:
            raise RuntimeError("ติดตั้ง FFmpeg เพื่อเตรียมไฟล์เสียงสำหรับอัปโหลด")
        self.session = session
        self.publish = publish
        self.call_id = str(uuid4())
        self.directory = PENDING / self.call_id
        self.stop = asyncio.Event()
        self.capture = WindowsConversation(device, capture_microphone, self.record)
        self.segments = {}
        self.partial = False
        self.ready_tracks = set()
        self.record_error = None
        self.recordings = None

    def record(self, track, pcm, offset):
        if self.record_error:
            return
        try:
            self.recordings.write(track, pcm, offset)
        except (OSError, wave.Error) as error:
            self.record_error = error
            self.capture.failed.set()

    async def send_json(self, event):
        """Receive SonioxTrack transcript events without a browser WebSocket."""
        segment = self.segments[(event["track"], event["id"])]
        segment["text"] = event["text"]
        segment["final"] = event["done"]
        if event["done"] and event["text"]:
            await self.publish(type="text", track=UI_TRACKS[event["track"]], text=event["text"])

    async def forward(self, tracks, receivers):
        while (event := await self.capture.messages.get()) is not None:
            if isinstance(event, bytes):
                index, _ = PACKET_HEADER.unpack_from(event)
                if tracks and not receivers[index].done():
                    try:
                        await tracks[index].audio(event[PACKET_HEADER.size:])
                    except (ClientError, ConnectionError, RuntimeError):
                        self.partial = True
                continue
            kind, index = event["type"], event["track"]
            if kind == "meter":
                await self.publish(type="meter", levels={UI_TRACKS[index]: event["level"]})
            elif kind in ("ready", "error"):
                await self.publish(type="status", track=UI_TRACKS[index],
                                   text=event.get("text", "พร้อมรับเสียง"))
                if kind == "ready":
                    self.ready_tracks.add(index)
                    if len(self.ready_tracks) == len(TRACKS):
                        await self.publish(type="recording_ready")
            elif kind in ("turn_start", "turn_end"):
                key = (index, event["id"])
                if kind == "turn_start":
                    self.segments[key] = {"track": TRACKS[index], "start_ms": round(event["start"] * 1000),
                                          "text": "", "final": False}
                else:
                    self.segments[key]["end_ms"] = round(event["end"] * 1000)
                if tracks and not receivers[index].done():
                    try:
                        await tracks[index].boundary(event)
                    except (ClientError, ConnectionError, RuntimeError):
                        self.partial = True

    async def run(self):
        self.directory.mkdir(parents=True)
        self.recordings = Recordings(self.directory)
        started_at = datetime.now(timezone.utc).isoformat()
        try:
            self.capture.start()
            async with AsyncExitStack() as stack:
                tracks = []
                try:
                    client = await stack.enter_async_context(ClientSession())
                    async with asyncio.timeout(8):
                        tracks = await open_stt(stack, client, self, self.key, ("th", "th"))
                except (ClientError, TimeoutError, OSError):
                    self.partial = True
                    await self.publish(type="archive_status", text="บันทึกเสียงอยู่ · Soniox เชื่อมต่อไม่สำเร็จ")
                receivers = [asyncio.create_task(track.receive()) for track in tracks]
                keepalives = [asyncio.create_task(track.keepalive()) for track in tracks]
                forward = asyncio.create_task(self.forward(tracks, receivers))
                waiters = [asyncio.create_task(self.stop.wait()), asyncio.create_task(self.capture.failed.wait())]
                try:
                    remaining = max(0, MAX_SECONDS - (perf_counter_ns() - self.capture.origin) / 1e9)
                    await asyncio.wait(waiters + [forward], timeout=remaining, return_when=asyncio.FIRST_COMPLETED)
                    await self.capture.finish()
                    self.capture.messages.put_nowait(None)
                    await forward
                    self.partial |= self.capture.failed.is_set()
                    speech_tracks = {row["track"] for row in self.segments.values()}
                    active_receivers = []
                    for track, receiver in zip(tracks, receivers):
                        if TRACKS[track.track] not in speech_tracks:
                            # Soniox rejects an end frame on a stream that never got audio.
                            receiver.cancel()
                            continue
                        active_receivers.append(receiver)
                        if not receiver.done():
                            try:
                                await track.end()
                            except (ClientError, ConnectionError, RuntimeError):
                                self.partial = True
                    if active_receivers:
                        try:
                            results = await asyncio.wait_for(
                                asyncio.gather(*active_receivers, return_exceptions=True), 12)
                            for result in results:
                                if isinstance(result, BaseException):
                                    self.partial = True
                                    LOG.warning("Soniox track did not finish: %s", type(result).__name__)
                        except TimeoutError:
                            self.partial = True
                            LOG.warning("Timed out waiting for final Soniox transcript")
                finally:
                    for task in (*waiters, forward, *receivers, *keepalives):
                        task.cancel()
                    await asyncio.gather(*waiters, forward, *receivers, *keepalives, return_exceptions=True)
        finally:
            try:
                if hasattr(self.capture, "tracks") and not self.capture.stop.is_set():
                    await self.capture.finish()
                duration = max(self.recordings.frames)
                for index in range(2):
                    self.recordings.pad(index, duration)
            finally:
                self.recordings.close()
        if self.record_error:
            raise RuntimeError("บันทึกไฟล์เสียงไม่สำเร็จ · ตรวจพื้นที่บนเครื่อง")
        if not duration:
            for name in TRACKS:
                (self.directory / f"{name}.wav").unlink()
            self.directory.rmdir()
            return None
        await self.publish(type="archive_status", text="กำลังเตรียมไฟล์เสียงเพื่อส่ง")
        await encode_tracks(self.encoder, self.directory)
        segments = sorted((row for row in self.segments.values() if row["text"] and "end_ms" in row),
                          key=lambda row: row["start_ms"])
        partial = self.partial or any(not row["final"] for row in self.segments.values())
        manifest = {
            "id": self.call_id, "workspace_id": self.session["workspace_id"], "owner_id": self.session["owner_id"],
            "started_at": started_at, "duration_ms": max(1, round(duration * 1000 / RATE)),
            "transcript_status": "partial" if partial else "complete", "segments": segments,
        }
        temporary = self.directory / "manifest.tmp"
        temporary.write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
        temporary.replace(self.directory / "manifest.json")
        return manifest
