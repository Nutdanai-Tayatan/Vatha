const state = document.getElementById('state');
document.getElementById('start').onclick = async () => {
  try {
    const code = document.getElementById('code').value.trim();
    if (!/^[A-Za-z0-9_-]{20,30}$/.test(code)) throw new Error('ใส่รหัสจากหน้า Vatha');
    const [tab] = await chrome.tabs.query({active:true, currentWindow:true});
    const result = await chrome.runtime.sendMessage({target:'worker', action:'start', code, tabId:tab.id});
    if (!result?.ok) throw new Error(result?.error || 'ติดต่อ Vatha บนเครื่องไม่ได้');
    state.textContent = 'กำลังจับเสียงแท็บนี้';
  } catch (error) { state.textContent = error.message; }
};
document.getElementById('stop').onclick = async () => {
  const result = await chrome.runtime.sendMessage({target:'worker', action:'stop'});
  state.textContent = result?.ok ? 'หยุดแล้ว' : result?.error || 'หยุดไม่สำเร็จ';
};
