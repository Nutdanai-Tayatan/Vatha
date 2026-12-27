"""Stream the selected WASAPI microphone to the local microphone test page."""
import asyncio

from mic_live import MicComparisonSession


class BrowserMicSession(MicComparisonSession):
    def accept(self, track, pcm, rate):
        offset = len(self.recording)
        super().accept(track, pcm, rate)
        if len(self.recording) > offset:
            self.server.messages.put_nowait(bytes(self.recording[offset:]))

    async def close_input(self):
        await super().close_input()
        await self.server.publish(type="input_closed")


class MicSocket:
    def __init__(self, socket, model):
        self.socket = socket
        self.model = model
        self.messages = asyncio.Queue()

    async def publish(self, **event):
        self.messages.put_nowait(event)

    async def forward(self):
        try:
            while (message := await self.messages.get()) is not None:
                if isinstance(message, bytes):
                    await self.socket.send_bytes(message)
                else:
                    await self.socket.send_json(message)
        except (ConnectionError, RuntimeError):
            return
