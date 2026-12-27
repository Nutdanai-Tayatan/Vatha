async function capture({action, code, tabId}) {
  const exists = await chrome.offscreen.hasDocument();
  if (action === 'stop') {
    if (exists) await chrome.runtime.sendMessage({target:'offscreen', action:'stop'});
    return {ok:true};
  }
  const tab = await chrome.tabs.get(tabId);
  if (!tab.url || new URL(tab.url).origin !== 'https://meet.google.com') {
    throw new Error('เปิดแท็บ Google Meet ก่อน');
  }
  if (!exists) {
    await chrome.offscreen.createDocument({
      url:'offscreen.html', reasons:['USER_MEDIA'],
      justification:'Capture audio from the single Meet tab that the user selected'
    });
  }
  const streamId = await chrome.tabCapture.getMediaStreamId({targetTabId:tabId});
  return chrome.runtime.sendMessage({target:'offscreen', action:'start', code, streamId});
}

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (message.target !== 'worker') return;
  capture(message).then(respond, error => respond({error:error.message}));
  return true;
});
