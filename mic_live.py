"""Microphone-only streaming and a replay of the original fixed-window method."""
import asyncio
from collections import deque
import threading

from faster_whisper.vad import get_vad_model
import numpy as np
from scipy.signal import resample_poly

from app import RATE, Session

MIC_LIVE = "mic-live"
FRAME_SAMPLES = 2048  # Four 512-sample Silero windows at 16 kHz.
FRAME_BYTES = FRAME_SAMPLES * 2
PAUSE_FRAMES = 5       # 640 ms
MAX_FRAMES = 78        # Just under ten seconds of uninterrupted audio.
DRAFT_FRAMES = 15      # First draft is eligible after about two seconds.
LEGACY_BYTES = RATE * 2 * 3


def samples_from_pcm(pcm):
    return np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768


class PauseChunks:
    def __init__(self):
        self.frames = bytearray()
        self.frame_count = 0
        self.silence = 0
        self.spoken = False

    def add(self, frame, speech):
        self.frames.extend(frame)
        self.frame_count += 1
        self.spoken |= speech
        self.silence = 0 if speech else self.silence + 1
        if self.frame_count >= MAX_FRAMES or (self.spoken and self.silence >= PAUSE_FRAMES):
            return self.take()
        return None

    def take(self, tail=b""):
        pcm = bytes(self.frames) + tail
        self.frames.clear()
        self.frame_count = self.silence = 0
        self.spoken = False
        return pcm


class MicComparisonSession(Session):
    def __init__(self, server, mic, language):
        super().__init__(server, MIC_LIVE, mic, language)
        self.recording = bytearray()
        self.frames = bytearray()
        self.history = deque(maxlen=8)
        self.detector = get_vad_model()
        self.chunks = PauseChunks()
        self.pending = deque()
        self.wake = asyncio.Event()
        self.preview = None
        self.generation = 0
        self.last_draft_frame = 0
        self.pending_bytes = 0
        self.decoded_bytes = 0
        self.failed_blocks = 0
        self.input_overflows = 0
        self.input_finished = False

    def start(self, _pid):
        self.tasks = [asyncio.create_task(self.meters()), asyncio.create_task(self.decode_live())]
        self.threads = [threading.Thread(target=self.capture_mic, daemon=True)]
        self.threads[0].start()

    def microphone_packet(self, data, frames, timing, status):
        if status.input_overflow:
            self.input_overflows += 1
        super().microphone_packet(data, frames, timing, status)

    def accept(self, track, pcm, rate):
        # OS callbacks already queued before Stop still belong to this take.
        if track != "agent" or self.input_finished or not pcm:
            return
        samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32)
        self.levels["agent"] = max(float(np.sqrt(np.mean(np.square(samples / 32768)))),
                                   self.levels["agent"] * .7)
        if rate != RATE:
            pcm = np.clip(resample_poly(samples, RATE, rate), -32768, 32767).astype("<i2").tobytes()
        self.recording.extend(pcm)
        self.frames.extend(pcm)
        while len(self.frames) >= FRAME_BYTES:
            frame = bytes(self.frames[:FRAME_BYTES])
            del self.frames[:FRAME_BYTES]
            self.history.append(frame)
            probabilities = self.detector(samples_from_pcm(b"".join(self.history)))
            speech = bool(np.any(probabilities[-4:] >= .45))
            final = self.chunks.add(frame, speech)
            if final is not None:
                self.queue_final(final)
            elif (speech and not self.pending and self.chunks.frame_count >= DRAFT_FRAMES
                  and self.chunks.frame_count - self.last_draft_frame >= DRAFT_FRAMES):
                self.last_draft_frame = self.chunks.frame_count
                self.preview = (self.generation, bytes(self.chunks.frames))
                self.wake.set()

    def queue_final(self, pcm):
        self.preview = None
        self.generation += 1
        self.last_draft_frame = 0
        if pcm:
            self.pending.append(pcm)
            self.pending_bytes += len(pcm)
        self.wake.set()

    def decode_block(self, pcm):
        return self.decode(samples_from_pcm(pcm))

    async def decode_live(self):
        while True:
            await self.wake.wait()
            if self.pending:
                pcm = self.pending.popleft()
                try:
                    text = await self.loop.run_in_executor(self.pool, self.decode_block, pcm)
                    self.decoded_bytes += len(pcm)
                    await self.server.publish(type="mic_final", track="agent", text=text)
                except Exception as error:
                    self.failed_blocks += 1
                    await self.status("agent", f"ถอดเสียงช่วงหนึ่งไม่สำเร็จ · {error}")
                finally:
                    self.pending_bytes -= len(pcm)
            elif self.input_finished:
                return
            elif self.preview:
                generation, pcm = self.preview
                self.preview = None
                try:
                    text = await self.loop.run_in_executor(self.pool, self.decode_block, pcm)
                except Exception:
                    # Preview failure never cancels or skips the finalized audio.
                    continue
                if generation == self.generation and text:
                    await self.server.publish(type="mic_draft", track="agent", text=text)
            else:
                self.wake.clear()

    async def meters(self):
        while not self.input_finished or self.pending_bytes:
            await self.server.publish(type="meter", levels={"agent": self.levels["agent"]})
            await self.server.publish(type="mic_pending", seconds=self.pending_bytes / (2 * RATE))
            await asyncio.sleep(.2)

    async def finish(self):
        if self.closed:
            return
        self.closed = True
        self.stop.set()
        await self.close_input()
        self.input_finished = True
        self.queue_final(self.chunks.take(bytes(self.frames)))
        self.frames.clear()
        self.history.clear()
        await asyncio.gather(*self.tasks)
        self.pool.shutdown()

    async def close_input(self):
        if self.threads:
            await asyncio.to_thread(self.threads[0].join)

    def legacy_comparison(self):
        lines = []
        for offset in range(0, len(self.recording), LEGACY_BYTES):
            block = samples_from_pcm(self.recording[offset:offset + LEGACY_BYTES])
            if np.max(np.abs(block)) >= .002:
                text = self.decode(block)
                if text:
                    lines.append(text)
        return lines

    def result(self):
        return {
            "seconds": len(self.recording) / (2 * RATE),
            "pending_bytes": self.pending_bytes,
            "unprocessed_bytes": len(self.recording) - self.decoded_bytes,
            "input_overflows": self.input_overflows,
            "failed_blocks": self.failed_blocks,
        }
