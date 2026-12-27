let capture = null;
let starting = false;

function close(current) {
  if (capture !== current) return;
  capture = null;
  current.socket?.close();
  current.stream?.getTracks().forEach(track => track.stop());
  if (current.context) void current.context.close();
}

async function start({code, streamId}) {
  if (capture || starting) throw new Error('กำลังจับเสียงแท็บอยู่');
  starting = true;
  const current = {};
  capture = current;
  try {
    current.socket = new WebSocket('ws://127.0.0.1:38731/tab', code);
    await new Promise((resolve, reject) => {
      current.socket.onopen = resolve;
      current.socket.onerror = () => reject(new Error('เริ่มโหมด Meet ที่หน้า Vatha แล้วลองใหม่'));
    });
    current.socket.onclose = () => close(current);
    const stream = await navigator.mediaDevices.getUserMedia({
      audio:{mandatory:{chromeMediaSource:'tab',chromeMediaSourceId:streamId}},
      video:false,
    });
    if (capture !== current) {
      stream.getTracks().forEach(track => track.stop());
      throw new Error('เซสชันปิดแล้ว');
    }
    current.stream = stream;
    stream.getAudioTracks()[0].onended = () => close(current);
    // Keep the selected tab audible through the current Windows output.
    const context = current.context = new AudioContext({sampleRate:16000});
    await context.audioWorklet.addModule('pcm.js');
    const source = context.createMediaStreamSource(stream);
    const pcm = new AudioWorkletNode(context, 'vatha-pcm');
    pcm.port.onmessage = ({data}) => {
      if (current.socket.readyState === WebSocket.OPEN) current.socket.send(data);
    };
    source.connect(context.destination);
    source.connect(pcm).connect(context.destination);
    await context.resume();
  } catch (error) {
    close(current);
    throw error;
  } finally {
    starting = false;
  }
}

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (message.target !== 'offscreen') return;
  if (message.action === 'stop') {
    if (capture) close(capture);
    respond({ok:true});
    return;
  }
  start(message).then(() => respond({ok:true}), error => respond({error:error.message}));
  return true;
});
