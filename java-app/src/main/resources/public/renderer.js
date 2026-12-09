const $ = id => document.getElementById(id);
const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const windowInfo = window.wasel.windowInfo;
document.body.dataset.view = windowInfo.role;
const appChannel = new BroadcastChannel('wasel-desktop-v1');
let callWindowReady = false;
appChannel.addEventListener('message', event => { if (event.data?.type === 'call-window-ready') callWindowReady = true; });
appChannel.addEventListener('message', event => {
  if (windowInfo.role === 'monitor' && event.data?.type === 'call-ringing') {
    playNotification('call'); $('monitorStatusText').textContent = `دعوة مكالمة من ${event.data.name || 'مستخدم'}`;
  }
});
const MAX_FILE_BYTES = 1024 * 1024 * 1024, UPLOAD_CHUNK_BYTES = 1024 * 1024;
const HISTORY_PAGE_SIZE = 200, IMAGE_PREVIEW_MAX_BYTES = 8 * 1024 * 1024;
let myName = localStorage.getItem('wasel-name') || 'مستخدم';
let clientId = localStorage.getItem('wasel-client-id');
if (!clientId) { clientId = `w${crypto.randomUUID().replaceAll('-', '')}`; localStorage.setItem('wasel-client-id', clientId); }
let connected = false, connecting = false, sendingMessage = false, hostMode = false, currentHost = null, hostFileAddress = '';
let pendingFile = null, localStream = null, callMode = null, currentMembers = [], socket = null;
let connectionMode = localStorage.getItem('wasel-connection-mode') || 'direct', p2pActive = false, localPeerSocket = null, selfFileAddress = '127.0.0.1';
const MANUAL_PROTOCOL_TTL_MS = 30 * 60 * 1000;
let protocolPolicy = localStorage.getItem('wasel-protocol-policy') || 'auto';
let manualProtocolMode = localStorage.getItem('wasel-manual-protocol-mode') || '';
let manualProtocolUntil = Number(localStorage.getItem('wasel-manual-protocol-until') || 0);
if (protocolPolicy !== 'manual' || !['direct','host'].includes(manualProtocolMode) || manualProtocolUntil <= Date.now()) {
  protocolPolicy = 'auto'; manualProtocolMode = ''; manualProtocolUntil = 0;
  localStorage.setItem('wasel-protocol-policy','auto'); localStorage.removeItem('wasel-manual-protocol-mode'); localStorage.removeItem('wasel-manual-protocol-until');
}
const discoveredPresence = new Map();
let autoProtocolCandidate = '', autoProtocolCandidateAt = 0;
const peerSockets = new Map(), discoveredPeers = new Map(), signalSockets = new Map(), peerConnectErrors = new Map();
let localServerMembers = [];
function directPeerTransport(peerId) {
  return window.WaselNetworkRouting.directPeerTransport(peerId, peerSockets, localPeerSocket, localServerMembers);
}
function directPeerConnected(peerId) { return Boolean(directPeerTransport(peerId)); }
if (!['direct', 'host'].includes(connectionMode)) connectionMode = 'direct';
let appSettings = { networkInterface: 'auto', discoveryIntervalMs: 1800, autoConnect: true, openAtLogin: false, theme: 'light', defaultSaveDirectory: '', soundNotifications: true, sharePrinters: false, sharedPrinterIds: [] };
let discoveredRoom = null, discoveredRoomLastSeen = 0, networkSettingsView = null;
let printerView = null;
let contacts = [], groups = [], currentChat = ['workspace','private'].includes(windowInfo.role) && windowInfo.targetId && windowInfo.targetId !== 'general' ? `user:${windowInfo.targetId}` : 'general', allMessages = (() => { try { const saved = JSON.parse(localStorage.getItem('wasel-p2p-history') || '[]'); return Array.isArray(saved) ? saved.slice(-500) : []; } catch (_) { return []; } })(), searchTerm = '';
const MESSAGE_LOOKUP_CACHE_LIMIT = 1500;
const messageById = new Map(allMessages.filter(message => message?.id).map(message => [message.id, message]));
const savedPrivateTextIds = new Set();
try {
  const saved = JSON.parse(localStorage.getItem('wasel-saved-private-texts') || '[]');
  if (Array.isArray(saved)) for (const message of saved) {
    if (message?.id && message.type === 'text' && message.channel === 'direct' && !message.groupId && message.toId) {
      savedPrivateTextIds.add(message.id);
      const existing = messageById.get(message.id);
      if (existing) Object.assign(existing, message);
      else { allMessages.push(message); messageById.set(message.id, message); }
    }
  }
  allMessages.sort((a,b)=>(a.time||0)-(b.time||0)||String(a.id).localeCompare(String(b.id)));
} catch (_) { }
const historyCursors = new Map(), requestedChatHistory = new WeakMap();
let historyViewEnd = null, olderHistoryRequest = null, historyCacheTimer = null;
let acceptingCall = false, startingCall = false, callTransport = null, callPeerId = null, callOwnerId = null, activeCallId = null;
const peers = new Map();
const remoteMediaElements = new Map();
const deferredDescriptions = new Map();
const deferredCandidates = new Map();
let callGeneration = 0;

function toast(message) {
  const element = $('toast');
  element.textContent = message;
  element.classList.remove('hidden');
  setTimeout(() => element.classList.add('hidden'), 3500);
}
let notificationAudioContext = null;
function prepareNotificationAudio() {
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    notificationAudioContext ||= new AudioContextClass();
    if (notificationAudioContext.state === 'suspended') notificationAudioContext.resume().catch(() => {});
  } catch (_) { }
}
document.addEventListener('pointerdown', prepareNotificationAudio);
function playNotification(kind) {
  if (appSettings.soundNotifications === false || !notificationAudioContext || notificationAudioContext.state !== 'running') return;
  const context = notificationAudioContext, now = context.currentTime;
  const tones = kind === 'call' ? [660, 880] : kind === 'join' ? [660] : kind === 'leave' ? [420] : [760];
  tones.forEach((frequency, index) => {
    const oscillator = context.createOscillator(), gain = context.createGain(), start = now + index * 0.11;
    oscillator.type = 'sine'; oscillator.frequency.value = frequency; gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(0.035, start + 0.02); gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.16);
    oscillator.connect(gain); gain.connect(context.destination); oscillator.start(start); oscillator.stop(start + 0.17);
  });
}
function showDialog(title, message, { value = '', multiline = false, yesNo = false, confirmText = 'موافق' } = {}) {
  return new Promise(resolve => {
    const dialog = document.createElement('dialog'); dialog.className = 'wasel-prompt-dialog';
    const panel = document.createElement('div'); panel.className = 'wasel-prompt-panel';
    const heading = document.createElement('h2'); heading.textContent = title;
    const description = document.createElement('p'); description.textContent = message;
    panel.append(heading, description);
    let field = null;
    if (!yesNo) {
      field = document.createElement(multiline ? 'textarea' : 'input'); field.value = value; field.maxLength = 5000; field.placeholder = multiline ? 'اكتب رسالتك هنا…' : '';
      field.className = 'wasel-prompt-field'; panel.append(field);
    }
    const actions = document.createElement('div'); actions.className = 'wasel-prompt-actions';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'call-control'; cancel.textContent = yesNo ? 'رفض' : 'إلغاء';
    const accept = document.createElement('button'); accept.type = 'button'; accept.className = 'icon-btn primary'; accept.textContent = yesNo ? 'قبول' : confirmText;
    actions.append(cancel, accept); panel.append(actions); dialog.append(panel); document.body.append(dialog);
    let settled = false;
    const finish = result => { if (settled) return; settled = true; if (dialog.open) dialog.close(); dialog.remove(); resolve(result); };
    cancel.onclick = () => finish(yesNo ? false : null);
    accept.onclick = () => finish(yesNo ? true : (field.value.trim() || null));
    dialog.addEventListener('cancel', event => { event.preventDefault(); finish(yesNo ? false : null); }, { once: true });
    dialog.addEventListener('keydown', event => { if (!multiline && !yesNo && event.key === 'Enter') { event.preventDefault(); accept.click(); } });
    dialog.showModal(); field?.focus();
  });
}
function formatTime(value) { return new Date(value || Date.now()).toLocaleTimeString('ar', { hour: '2-digit', minute: '2-digit' }); }
function fileUrl(id, message = {}) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) return '#';
  const address = message.fileHost || currentHost?.address;
  const port = message.filePort || currentHost?.filePort || 43822;
  return address ? `http://${address}:${port}/api/files/${encodeURIComponent(id)}` : '#';
}
function addMessage(message, target = $('messages')) {
  if (target === $('messages')) target.querySelector('.welcome')?.remove();
  if (message.type === 'system') {
    const line = document.createElement('div');
    line.className = 'system-message';
    line.textContent = message.text;
    target.append(line);
    return;
  }
  const mine = message.senderClientId ? message.senderClientId === clientId : message.senderId === window._socketId;
  const row = document.createElement('div');
  row.className = `message${mine ? ' mine' : ''}`;
  const initial = escapeHtml((message.user || '?').slice(0, 1));
  let content = escapeHtml(message.text || '');
  if (message.type === 'file') {
    const url = fileUrl(message.id, message);
    const mime = String(message.mime || '').toLowerCase();
    const preview = Number(message.size || 0) <= IMAGE_PREVIEW_MAX_BYTES && /^image\/(png|jpeg|gif|webp|avif)$/.test(mime)
      ? `<img class="image-preview" src="${url}?preview=1" alt="${escapeHtml(message.name)}" loading="lazy">` : '';
    const player = mime.startsWith('audio/') ? `<audio class="inline-audio" controls preload="none" src="${url}?preview=1"></audio>`
      : mime.startsWith('video/') ? `<video class="inline-video" controls preload="metadata" src="${url}?preview=1"></video>` : '';
    const printAction = mine ? `<button type="button" class="preview-button print-action" data-print-id="${escapeHtml(message.id)}">طباعة عبر مستخدم</button>` : '';
    content = `<div class="file-card"><a class="file-download" download="${escapeHtml(message.name)}" href="${url}"><span class="file-icon">▤</span><span class="file-label">${escapeHtml(message.name)}<small>ملف مشترك · ${escapeHtml(message.user)} · ${formatSize(message.size)}</small></span><span>تنزيل</span></a><button type="button" class="preview-button" data-preview-id="${escapeHtml(message.id)}">معاينة</button>${printAction}</div>${preview}${player}`;
  }
  const status = mine && message.channel !== 'general' ? `<span class="delivery-state">${(message.readBy || []).length ? '✓✓ تمت القراءة' : (message.deliveredTo || []).length ? '✓ تم التسليم' : '◷ قيد التسليم'}</span>` : '';
  row.innerHTML = `<div class="msg-avatar">${initial}</div><div class="bubble-wrap"><div class="msg-meta"><b>${escapeHtml(message.user || 'النظام')}</b><span class="msg-time">${formatTime(message.time)}</span>${status}</div><div class="bubble">${content}</div></div>`;
  row.dataset.messageId = message.id || '';
  if (windowInfo.role === 'private' && isOneToOnePrivateMessage(message) && message.type === 'text') {
    const save = document.createElement('button'); save.type = 'button'; save.className = 'preview-button';
    if (savedPrivateTextIds.has(message.id)) { save.textContent = 'محفوظ على هذا الجهاز'; save.disabled = true; }
    else { save.textContent = 'حفظ النص على هذا الجهاز'; save.dataset.savePrivateId = message.id; }
    row.querySelector('.bubble-wrap').append(save);
  }
  target.append(row);
}
function rememberMessage(message) {
  if (!message?.id) return;
  messageById.delete(message.id); messageById.set(message.id, message);
  while (messageById.size > MESSAGE_LOOKUP_CACHE_LIMIT) messageById.delete(messageById.keys().next().value);
}
function lookupMessage(id) {
  const cached = messageById.get(id);
  if (cached) { rememberMessage(cached); return cached; }
  const found = allMessages.find(message => message?.id === id);
  if (found) rememberMessage(found);
  return found || null;
}
function showFilePreview(message) {
  const dialog = $('fileViewer'), body = $('fileViewerBody'), mime = String(message.mime || '').toLowerCase();
  const url = `${fileUrl(message.id, message)}?preview=1`;
  $('fileViewerTitle').textContent = message.name || 'معاينة الملف'; body.replaceChildren();
  if (/\.(docx?|xlsx?|pptx?)$/i.test(message.name || '')) {
    const frame = document.createElement('iframe'); frame.className = 'viewer-frame'; frame.title = `معاينة ${message.name || 'مستند Office'}`; frame.sandbox = 'allow-same-origin'; frame.src = url; body.append(frame);
  } else if (/^image\/(png|jpeg|gif|webp|avif)$/.test(mime)) {
    if (Number(message.size || 0) > IMAGE_PREVIEW_MAX_BYTES) body.textContent = 'الصورة أكبر من الحد المسموح للمعاينة؛ نزّلها لعرضها.';
    else { const image = document.createElement('img'); image.className = 'viewer-image'; image.src = url; image.alt = message.name || ''; image.onerror = () => { body.textContent = 'تعذرت معاينة الصورة؛ نزّل الملف للتحقق منه.'; }; body.append(image); }
  } else if (/^(audio|video)\//.test(mime)) {
    const media = document.createElement(mime.startsWith('audio/') ? 'audio' : 'video'); media.controls = true; media.autoplay = false; media.src = url; media.className = 'viewer-media'; body.append(media);
  } else if (mime === 'application/pdf' || mime === 'text/plain') {
    const frame = document.createElement('iframe'); frame.className = 'viewer-frame'; frame.title = `معاينة ${message.name || 'الملف'}`; frame.src = url; body.append(frame);
  } else {
    body.textContent = 'لا تتوفر معاينة داخلية لهذا النوع؛ يمكنك تنزيل الملف وفتحه بالتطبيق المناسب على Windows.';
  }
  dialog.showModal();
}
$('messages').addEventListener('click', event => {
  const saveButton = event.target.closest('[data-save-private-id]');
  if (saveButton) { const message = lookupMessage(saveButton.dataset.savePrivateId); if (message) savePrivateTextMessage(message); return; }
  const printButton = event.target.closest('[data-print-id]');
  if (printButton) { const message = lookupMessage(printButton.dataset.printId); if (message?.type === 'file') requestRemotePrint(message).catch(error => toast(error.message)); return; }
  const thumbnail = event.target.closest('.image-preview');
  if (thumbnail) {
  const message = lookupMessage(thumbnail.closest('.message')?.dataset.messageId);
    if (message?.type === 'file') showFilePreview(message);
    return;
  }
  const button = event.target.closest('[data-preview-id]');
  if (!button) return;
  const message = lookupMessage(button.dataset.previewId);
  if (message?.type === 'file') showFilePreview(message);
});
$('closeFileViewer').onclick = () => $('fileViewer').close();
function messageBelongs(message) {
  if (message.type === 'system') return false;
  if (currentChat === 'general') return message.channel === 'general' || message.channel === 'broadcast';
  if (currentChat.startsWith('user:')) {
    const id = currentChat.slice(5);
    return message.channel === 'direct' && ((message.senderClientId === clientId && message.toId === id) || (message.senderClientId === id && message.toId === clientId));
  }
  return currentChat.startsWith('group:') && message.groupId === currentChat.slice(6);
}
function persistHistoryCache() {
  if (connectionMode !== 'direct' || historyCacheTimer) return;
  historyCacheTimer = setTimeout(() => {
    historyCacheTimer = null;
    try { localStorage.setItem('wasel-p2p-history', JSON.stringify(allMessages.slice(-500))); } catch (_) { }
  }, 800);
}
function mergeMessages(messages) {
  const fresh = [];
  for (const message of messages || []) {
    if (!message?.id) continue;
    if (isOneToOnePrivateMessage(message) && !savedPrivateTextIds.has(message.id) && Number(message.time || 0) < Date.now() - 24 * 60 * 60 * 1000) continue;
    const old = messageById.get(message.id);
    if (old) Object.assign(old, message);
    else { rememberMessage(message); fresh.push(message); }
  }
  const compare = (a, b) => (a.time || 0) - (b.time || 0) || String(a.id).localeCompare(String(b.id));
  if (fresh.length) {
    fresh.sort(compare);
    if (!allMessages.length || compare(allMessages[allMessages.length - 1], fresh[0]) <= 0) allMessages.push(...fresh);
    else if (compare(fresh[fresh.length - 1], allMessages[0]) < 0) allMessages = fresh.concat(allMessages);
    else {
      const merged = []; let i = 0, j = 0;
      while (i < allMessages.length && j < fresh.length) merged.push(compare(allMessages[i], fresh[j]) <= 0 ? allMessages[i++] : fresh[j++]);
      allMessages = merged.concat(allMessages.slice(i), fresh.slice(j));
    }
  }
  purgeExpiredPrivateMessages();
  persistHistoryCache();
  return fresh.length;
}
function visibleMessages(chat = currentChat) {
  const query = searchTerm.toLocaleLowerCase();
  return allMessages.filter(message => messageBelongsFor(message, chat) && (!query || String(message.text || message.name || '').toLocaleLowerCase().includes(query)));
}
function messageBelongsFor(message, chat) {
  if (message.type === 'system') return false;
  if (chat === 'general') return message.channel === 'general' || message.channel === 'broadcast';
  if (chat.startsWith('user:')) {
    const id = chat.slice(5);
    return message.channel === 'direct' && ((message.senderClientId === clientId && message.toId === id) || (message.senderClientId === id && message.toId === clientId));
  }
  return chat.startsWith('group:') && message.groupId === chat.slice(6);
}
function historyCursor(source, chat) {
  let byChat = historyCursors.get(source);
  if (!byChat) { byChat = new Map(); historyCursors.set(source, byChat); }
  let state = byChat.get(chat);
  if (!state) { state = { beforeTime: Number.MAX_SAFE_INTEGER, beforeId: '\uffff', hasMore: true, loading: false }; byChat.set(chat, state); }
  return state;
}
function forgetHistorySource(source) {
  historyCursors.delete(source); requestedChatHistory.delete(source);
  if (olderHistoryRequest?.pending.delete(source)) finishOlderHistory();
}
function setHistoryCursor(source, chat, messages) {
  const cursor = historyCursor(source, chat);
  const first = messages?.[0];
  cursor.loading = false;
  cursor.hasMore = (messages || []).length >= HISTORY_PAGE_SIZE;
  if (first) { cursor.beforeTime = Number(first.time) || 0; cursor.beforeId = String(first.id || ''); }
  else cursor.hasMore = false;
}
function routeHistoryMessages(messages, source) {
  const owner = [...peerSockets.values()].find(item => item.socket === source)?.info;
  return (messages || []).map(message => {
    return message.type === 'file' ? { ...message, fileHost: owner?.address || (source === localPeerSocket ? '127.0.0.1' : currentHost?.address || '127.0.0.1'), filePort: owner?.filePort || currentHost?.filePort || 43822 } : message;
  });
}
function historySources() {
  if (connectionMode !== 'direct') return socket?.connected ? [socket] : [];
  const sources = [];
  if (localPeerSocket?.connected) sources.push(localPeerSocket);
  for (const item of peerSockets.values()) if (item.socket?.connected) sources.push(item.socket);
  return [...new Set(sources)];
}
function requestChatHistory(chat) {
  for (const source of historySources()) requestSourceChatHistory(source, chat);
}
function requestSourceChatHistory(source, chat) {
  let requested = requestedChatHistory.get(source);
  if (!requested) { requested = new Set(); requestedChatHistory.set(source, requested); }
  if (requested.has(chat)) return;
  requested.add(chat); source.emit('history-chat', { chat });
}
function requestOlderHistory() {
  if (olderHistoryRequest) return;
  const sources = historySources().filter(source => {
    const cursor = historyCursor(source, currentChat);
    return cursor.hasMore && !cursor.loading;
  });
  if (!sources.length) { toast('تم الوصول إلى أقدم الرسائل المحمّلة حالياً.'); return; }
  const beforeCount = visibleMessages().length;
  const request = olderHistoryRequest = { chat: currentChat, pending: new Set(sources), beforeCount, added: 0 };
  for (const source of sources) {
    const cursor = historyCursor(source, currentChat); cursor.loading = true;
    source.emit('history-before', { chat: currentChat, beforeTime: cursor.beforeTime, beforeId: cursor.beforeId });
  }
  setTimeout(() => {
    if (olderHistoryRequest !== request) return;
    for (const source of request.pending) historyCursor(source, request.chat).loading = false;
    request.pending.clear();
    finishOlderHistory();
  }, 10000);
}
function finishOlderHistory() {
  if (!olderHistoryRequest || olderHistoryRequest.pending.size) return;
  const request = olderHistoryRequest; olderHistoryRequest = null;
  if (request.chat !== currentChat) return;
  const nowCount = visibleMessages().length;
  historyViewEnd = request.beforeCount > 0 ? request.beforeCount : Math.min(nowCount, HISTORY_PAGE_SIZE);
  renderMessages();
}
function renderMessages() {
  const box = $('messages'); box.innerHTML = '';
  const list = visibleMessages();
  if (!list.length) {
    box.innerHTML = '<div class="welcome"><div class="welcome-icon">✦</div><h2>لا توجد رسائل هنا بعد</h2><p>ابدأ المحادثة مع فريقك على الشبكة المحلية.</p></div>';
    $('searchCount').textContent = searchTerm ? '0 نتيجة' : '';
    return;
  }
  const end = Math.min(historyViewEnd == null ? list.length : historyViewEnd, list.length);
  const start = Math.max(0, end - HISTORY_PAGE_SIZE);
  if (start > 0 || historyCursorHasMore()) {
    const older = document.createElement('button'); older.className = 'history-page-control';
    older.textContent = start > 0 ? 'عرض الرسائل الأقدم المحمّلة' : (olderHistoryRequest ? 'جارٍ تحميل الرسائل الأقدم…' : 'تحميل رسائل أقدم');
    older.disabled = Boolean(olderHistoryRequest);
    older.onclick = () => { if (start > 0) { historyViewEnd = start; renderMessages(); } else requestOlderHistory(); };
    box.append(older);
  }
  const fragment = document.createDocumentFragment();
  for (const message of list.slice(start, end)) addMessage(message, fragment);
  box.append(fragment);
  if (end < list.length) {
    const newer = document.createElement('button'); newer.className = 'history-page-control'; newer.textContent = 'عرض الرسائل الأحدث';
    newer.onclick = () => { const next = Math.min(list.length, end + HISTORY_PAGE_SIZE); historyViewEnd = next >= list.length ? null : next; renderMessages(); };
    box.append(newer);
  }
  $('searchCount').textContent = searchTerm ? `${list.length} نتيجة` : '';
  box.scrollTop = historyViewEnd == null ? box.scrollHeight : box.scrollHeight;
  markVisibleRead(list.slice(start, end));
}
function historyCursorHasMore() {
  return historySources().some(source => historyCursor(source, currentChat).hasMore);
}
function markVisibleRead(messages) {
  const pending = new Map();
  for (const message of messages) {
    if (message.senderClientId === clientId || message.channel === 'general' || message.channel === 'broadcast' || (message.readBy || []).includes(clientId)) continue;
    const source = connectionMode === 'direct' ? directPeerTransport(message.senderClientId) : socket;
    if (!source?.connected) continue;
    message.readBy ||= []; message.readBy.push(clientId);
    if (!pending.has(source)) pending.set(source, []);
    pending.get(source).push(message.id);
  }
  for (const [source, ids] of pending) for (let i = 0; i < ids.length; i += 500) source.emit('mark-read', { ids: ids.slice(i, i + 500) });
}
function updateDeliveryBadge(message) {
  const mine = message.senderClientId ? message.senderClientId === clientId : message.senderId === window._socketId;
  if (!mine || message.channel === 'general') return;
  const row = [...$('messages').querySelectorAll('.message')].find(item => item.dataset.messageId === message.id);
  if (!row) return;
  let badge = row.querySelector('.delivery-state');
  if (!badge) {
    badge = document.createElement('span'); badge.className = 'delivery-state';
    row.querySelector('.msg-meta')?.append(badge);
  }
  badge.textContent = (message.readBy || []).length ? '✓✓ تمت القراءة'
    : (message.deliveredTo || []).length ? '✓ تم التسليم' : '◷ قيد التسليم';
}
function formatSize(bytes = 0) {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} غ.ب`;
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} ك.ب` : `${(bytes / 1024 / 1024).toFixed(1)} م.ب`;
}
const pendingAutoSaveFiles = new Map();
const activeAutoSaveDownloads = new Set(), autoSaveRetries = new Map(), autoSaveTimeouts = new Map();
let autoSaveFolderNoticeShown = false;
function isOneToOnePrivateMessage(message) {
  return message?.channel === 'direct' && !message.groupId && message.toId &&
    ((message.senderClientId === clientId && message.toId !== clientId) || (message.toId === clientId && message.senderClientId !== clientId));
}
function purgeExpiredPrivateMessages() {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000, before = allMessages.length;
  const expired = [];
  allMessages = allMessages.filter(message => {
    const remove = isOneToOnePrivateMessage(message) && !savedPrivateTextIds.has(message.id) && Number(message.time || 0) < cutoff;
    if (remove) expired.push(message.id);
    return !remove;
  });
  for (const id of expired) messageById.delete(id);
  if (expired.length) persistHistoryCache();
  return before - allMessages.length;
}
function savePrivateTextMessage(message) {
  if (windowInfo.role !== 'private' || message?.type !== 'text' || !isOneToOnePrivateMessage(message)) return;
  try {
    const saved = JSON.parse(localStorage.getItem('wasel-saved-private-texts') || '[]');
    const next = Array.isArray(saved) ? saved.filter(item => item?.id !== message.id) : [];
    next.push(JSON.parse(JSON.stringify(message)));
    const retained = next.slice(-500);
    localStorage.setItem('wasel-saved-private-texts', JSON.stringify(retained));
    savedPrivateTextIds.clear(); retained.forEach(item => savedPrivateTextIds.add(item.id));
    purgeExpiredPrivateMessages(); persistHistoryCache(); renderMessages(); toast('حُفظ النص على هذا الجهاز ولن يُحذف مع انتهاء سجل الغرفة.');
  } catch (_) { toast('تعذر حفظ النص محلياً؛ قد تكون مساحة التطبيق ممتلئة.'); }
}
purgeExpiredPrivateMessages();
function isAutoSaveDocumentOrImage(message) {
  const ext = String(message?.name || '').split('.').pop().toLowerCase(), mime = String(message?.mime || '').toLowerCase();
  return mime.startsWith('image/') || ['pdf','doc','docx','xls','xlsx','ppt','pptx','txt','rtf','csv','odt','ods','odp'].includes(ext);
}
function autoSavePrivateAttachment(message) {
  if (!isOneToOnePrivateMessage(message) || message.type !== 'file' || message.senderClientId === clientId || !isAutoSaveDocumentOrImage(message)) return;
  pendingAutoSaveFiles.set(message.id, message);
  if (!appSettings.defaultSaveDirectory) {
    if (!autoSaveFolderNoticeShown) { toast('لتنزيل الصور والمستندات الخاصة تلقائياً، حدّد مجلد الحفظ في الإعدادات.'); autoSaveFolderNoticeShown = true; }
    return;
  }
  if(activeAutoSaveDownloads.has(message.id))return;
  let saved=[],claims={};
  try{saved=JSON.parse(localStorage.getItem('wasel-auto-saved-files')||'[]');}catch(_){}
  if(!Array.isArray(saved))saved=[];
  if(saved.includes(message.id)){pendingAutoSaveFiles.delete(message.id);return;}
  try{claims=JSON.parse(localStorage.getItem('wasel-auto-save-claims')||'{}');}catch(_){}
  if(!claims||Array.isArray(claims)||typeof claims!=='object')claims={};
  const now=Date.now();for(const [id,time] of Object.entries(claims))if(now-Number(time)>10*60*1000)delete claims[id];
  if(claims[message.id]&&now-Number(claims[message.id])<10*60*1000){pendingAutoSaveFiles.delete(message.id);return;}
  claims[message.id]=now;try{localStorage.setItem('wasel-auto-save-claims',JSON.stringify(claims));}catch(_){}
  try {
    const href=fileUrl(message.id,message);if(!href||href==='#')throw new Error('تعذر تحديد عنوان الملف.');
    activeAutoSaveDownloads.add(message.id);
    const link=document.createElement('a');link.href=href;link.download=message.name||'ملف';link.style.display='none';document.body.append(link);link.click();link.remove();
    toast(`بدأ تنزيل «${message.name||'الملف'}» إلى مجلد الحفظ المحدد.`);
    const timeoutMs=Math.min(30*60*1000,Math.max(120*1000,Number(message.size||0)/1024/1024*2000+60*1000));
    const timeout=setTimeout(()=>{autoSaveTimeouts.delete(message.id);if(activeAutoSaveDownloads.has(message.id))window.onWaselAutoSaveResult(message.id,false);},timeoutMs);
    autoSaveTimeouts.set(message.id,timeout);
  } catch(error) {
    delete claims[message.id];try{localStorage.setItem('wasel-auto-save-claims',JSON.stringify(claims));}catch(_){}
    window.onWaselAutoSaveResult(message.id,false,error.message||'تعذر بدء التنزيل.');
  }
}
window.onWaselAutoSaveResult = (messageId, success, reason = '') => {
  if(!activeAutoSaveDownloads.has(messageId))return;
  activeAutoSaveDownloads.delete(messageId);
  clearTimeout(autoSaveTimeouts.get(messageId));autoSaveTimeouts.delete(messageId);
  let claims={};try{claims=JSON.parse(localStorage.getItem('wasel-auto-save-claims')||'{}');}catch(_){}
  if(!claims||Array.isArray(claims)||typeof claims!=='object')claims={};
  delete claims[messageId];try{localStorage.setItem('wasel-auto-save-claims',JSON.stringify(claims));}catch(_){}
  const message=pendingAutoSaveFiles.get(messageId);if(!message)return;
  if(success) {
    let saved=[];try{saved=JSON.parse(localStorage.getItem('wasel-auto-saved-files')||'[]');}catch(_){}
    if(!Array.isArray(saved))saved=[];
    if(!saved.includes(messageId))saved.push(messageId);
    if(saved.length>1500)saved=saved.slice(-1000);
    try{localStorage.setItem('wasel-auto-saved-files',JSON.stringify(saved));}catch(_){}
    pendingAutoSaveFiles.delete(messageId);autoSaveRetries.delete(messageId);
    toast(`تم حفظ «${message.name||'الملف'}» في مجلد الحفظ المحدد.`);
  } else {
    const retries=autoSaveRetries.get(messageId)||0;
    if(retries<1&&appSettings.defaultSaveDirectory){autoSaveRetries.set(messageId,retries+1);setTimeout(()=>autoSavePrivateAttachment(message),5000);}
    else toast(`لم يكتمل حفظ «${message.name||'الملف'}»${reason?`: ${reason}`:'.'} لم يُسجّل كملف محفوظ؛ سيبقى في سجل المحادثة حتى انتهاء مدة الاحتفاظ.`);
  }
};
function flushPendingAutoSaves() { for (const message of pendingAutoSaveFiles.values()) autoSavePrivateAttachment(message); }
function renderMembers(members) {
  if (connectionMode === 'direct') { renderPeerMembers(); return; }
  const nextIds = new Set(members.map(member => member.id));
  for (const id of peers.keys()) if (!nextIds.has(id)) removeCallPeer(id);
  currentMembers = members;
  $('memberCount').textContent = members.length;
  $('members').innerHTML = members.map(user => `<button class="member member-button" data-chat="user:${escapeHtml(user.clientId)}"><span class="avatar">${escapeHtml(user.name.slice(0, 1))}</span>${escapeHtml(user.name)}<span class="green-dot"></span></button>`).join('');
  renderMonitorMembers();
}
function refreshPeerContacts() {
  for (const peer of discoveredPeers.values()) {
    let item = contacts.find(contact => contact.clientId === peer.clientId);
    if (!item) { item = { clientId: peer.clientId, name: peer.name || 'مستخدم', online: false }; contacts.push(item); }
    item.name = peer.name || item.name || 'مستخدم';
    item.online = directPeerConnected(peer.clientId);
  }
  renderChatOptions(); renderPeerMembers();
}
function renderPeerMembers() {
  const online = [...discoveredPeers.values()].filter(peer => directPeerConnected(peer.clientId));
  currentMembers = online.map(peer => ({ id: peer.remoteSessionId || localServerMembers.find(member => member.clientId === peer.clientId)?.id || peer.clientId, clientId: peer.clientId, name: peer.name || 'مستخدم' }));
  $('memberCount').textContent = online.length;
  $('members').innerHTML = [...discoveredPeers.values()].map(peer => `<button class="member member-button" data-chat="user:${escapeHtml(peer.clientId)}"><span class="avatar">${escapeHtml((peer.name || 'م').slice(0, 1))}</span>${escapeHtml(peer.name || 'مستخدم')}<span class="${directPeerConnected(peer.clientId) ? 'green-dot' : 'offline-mark'}"></span></button>`).join('');
  document.querySelectorAll('#members [data-chat]').forEach(button => button.onclick = () => selectChat(button.dataset.chat));
  renderMonitorMembers();
}
let sharedPrinterDirectory = new Map(), sharedPrinterStates = new Map(), printerDirectoryLastRefresh = 0;
function monitorOnlineUsers() {
  const users = new Map();
  if (connectionMode === 'direct') {
    for (const peer of discoveredPeers.values()) if (peer.clientId !== clientId) {
      const localMember = localServerMembers.find(member => member.clientId === peer.clientId);
      users.set(peer.clientId, { clientId: peer.clientId, name: peer.name || 'مستخدم', id: peer.remoteSessionId || localMember?.id || peer.clientId, connected: directPeerConnected(peer.clientId), protocol: 'direct', presenceOnly: false, lastSeen: peer.lastSeen });
    }
  } else {
    for (const user of currentMembers) if (user.clientId !== clientId) users.set(user.clientId, { clientId: user.clientId, name: user.name || 'مستخدم', id: user.id, connected: true, protocol: 'host', presenceOnly: false });
  }
  const ttl = Math.max(15000, (appSettings.discoveryIntervalMs || 1800) * 6), now = Date.now();
  for (const [id, presence] of discoveredPresence) {
    if (now - (presence.seenAt || 0) > ttl) { discoveredPresence.delete(id); continue; }
    if (id !== clientId && !users.has(id)) users.set(id, { clientId: id, name: presence.name || 'مستخدم', id, connected: false, protocol: presence.mode, presenceOnly: true, lastSeen: presence.seenAt });
  }
  return [...users.values()];
}
function renderMonitorMembers() {
  if (windowInfo.role !== 'monitor' || !$('monitorMembers')) return;
  const users = monitorOnlineUsers(), selected = new Set([...$('monitorMembers').querySelectorAll('input:checked')].map(input => input.value));
  const connectedCount = users.filter(user => user.connected).length;
  $('monitorOnlineCount').textContent = connectedCount === users.length ? String(connectedCount) : `${connectedCount}/${users.length}`;
  $('monitorOnlineCount').title = 'متصل / مكتشف';
  if (!users.length) { $('monitorMembers').innerHTML = '<div class="monitor-empty">لا يوجد أشخاص متصلون الآن. ستظهر الأجهزة المكتشفة تلقائياً.</div>'; return; }
  $('monitorMembers').innerHTML = users.map(user => {
    const printers = sharedPrinterDirectory.get(user.clientId) || [];
    const state = user.connected ? `متصل${printers.length ? ` · ${printers.length} طابعة مشتركة` : ''}` : user.presenceOnly ? 'مكتشف عبر UDP · لم يكتمل اتصال الغرفة' : peerConnectErrors.has(user.clientId) ? 'مكتشف · تعذر اتصال P2P؛ تحقق من جدار الحماية' : 'مكتشف عبر UDP · جارٍ اتصال P2P';
    return `<article class="monitor-user" data-user="${escapeHtml(user.clientId)}"><input class="monitor-user-check" type="checkbox" value="${escapeHtml(user.clientId)}" aria-label="تحديد ${escapeHtml(user.name)}" ${selected.has(user.clientId) ? 'checked' : ''} ${user.connected ? '' : 'disabled'}><div class="monitor-user-info" data-open-user="${escapeHtml(user.clientId)}" title="${user.connected ? 'انقر مرتين لفتح المحادثة' : 'الجهاز مكتشف لكن الاتصال لم يكتمل'}"><div class="monitor-user-name">${escapeHtml(user.name)}</div><div class="monitor-user-state ${user.connected ? 'online' : 'discovered'}">${escapeHtml(state)}</div></div><button class="monitor-action" data-user-action="chat" title="فتح المحادثة مع ${escapeHtml(user.name)}" ${user.connected ? '' : 'disabled'}>✉</button><button class="monitor-action" data-user-action="audio" title="دعوة صوتية" ${user.connected ? '' : 'disabled'}>☎</button><button class="monitor-action" data-user-action="video" title="دعوة فيديو" ${user.connected ? '' : 'disabled'}>▣</button></article>`;
  }).join('');
  $('monitorMembers').querySelectorAll('[data-open-user]').forEach(element => element.addEventListener('dblclick', () => { const user = users.find(item => item.clientId === element.dataset.openUser); if (!user) return; if (!user.connected) return toast('الجهاز ظاهر على الشبكة لكن اتصال P2P لم يكتمل؛ تحقق من السماح لواصل عبر جدار حماية Windows على TCP 43823.'); openPrivateWindow(user.clientId, user.name); }));
  $('monitorMembers').querySelectorAll('[data-user-action]').forEach(button => button.addEventListener('click', () => {
    const card = button.closest('[data-user]'), target = users.find(user => user.clientId === card?.dataset.user); if (!target) return;
    if (button.dataset.userAction === 'chat') openWorkspace(target.clientId, target.name);
    else requestCallWindow(button.dataset.userAction === 'video' ? 'video' : 'audio', [target]);
  }));
  if (Date.now() - printerDirectoryLastRefresh > 15000) refreshSharedPrinterDirectory();
}
async function openWorkspace(targetId, targetName = 'محادثة عامة') {
  try { await window.wasel.openWindow({ view: 'workspace', targetId: targetId || 'general', targetName }); }
  catch (error) { toast(`تعذر فتح نافذة المحادثة: ${error.message}`); }
}
async function openPrivateWindow(targetId, targetName = 'مستخدم') {
  try { await window.wasel.openWindow({ view: 'private', targetId, targetName }); }
  catch (error) { toast(`تعذر فتح النافذة الثنائية: ${error.message}`); }
}
async function requestCallWindow(mode, targets = []) {
  if (windowInfo.role === 'call') return startCall(mode, true, null, targets);
  if (connectionMode === 'direct' && targets.length > 1) targets = targets.slice(0, 1);
  if (!targets.length) return toast('حدّد مستخدماً واحداً على الأقل من قائمة المتصلين.');
  try {
    await window.wasel.openWindow({ view: 'call' });
    if (!callWindowReady) await new Promise(resolve => {
      const timer = setTimeout(() => { appChannel.removeEventListener('message', ready); resolve(); }, 5000);
      const ready = event => { if (event.data?.type === 'call-window-ready') { clearTimeout(timer); appChannel.removeEventListener('message', ready); resolve(); } };
      appChannel.addEventListener('message', ready);
    });
    appChannel.postMessage({ type: 'start-call', mode, targets: targets.map(user => ({ clientId: user.clientId, name: user.name })) });
  } catch (error) { toast(`تعذر فتح نافذة الاتصال: ${error.message}`); }
}
function selectedMonitorTargets() {
  const ids = new Set([...$('monitorMembers').querySelectorAll('input:checked')].map(input => input.value));
  return monitorOnlineUsers().filter(user => ids.has(user.clientId));
}
function renderMonitorPrinters() {
  if (windowInfo.role !== 'monitor' || !$('monitorPrinters')) return;
  const rows = [...sharedPrinterDirectory.entries()].flatMap(([client, printers]) => {
    const owner = monitorOnlineUsers().find(user => user.clientId === client);
    return owner?.connected ? printers.map(printer => `<button type="button" class="monitor-printer" data-owner="${escapeHtml(client)}" data-printer-id="${escapeHtml(printer.id)}" data-printer-name="${escapeHtml(printer.name||'طابعة')}" data-owner-name="${escapeHtml(owner.name)}" title="اسحب ملفاً للطباعة أو اضغط لاختياره"><span>🖨 ${escapeHtml(printer.name || 'طابعة')}</span><small>${escapeHtml(owner.name)} · أسقط ملفاً للطباعة</small></button>`) : [];
  });
  const users = monitorOnlineUsers(), discoveredButDisconnected = users.filter(user => !user.connected).length, connected = users.filter(user => user.connected).length;
  const timedOut = users.filter(user => user.connected && sharedPrinterStates.get(user.clientId) === 'timeout').length;
  const loading = users.some(user => user.connected && sharedPrinterStates.get(user.clientId) === 'loading');
  const empty = discoveredButDisconnected ? `اكتُشف ${discoveredButDisconnected} جهاز عبر UDP، لكن لم يكتمل اتصال TCP لجلب الطابعات. اسمح لواصل عبر جدار حماية Windows على TCP 43823.` : timedOut ? 'انتهت مهلة طلب قائمة الطابعات من جهاز متصل. تحقق من جدار الحماية وإصدار واصل في الجهاز الآخر، ثم اضغط تحديث.' : loading ? 'جارٍ الاستعلام من الأجهزة المتصلة…' : connected ? 'لم يعلن أي جهاز متصل طابعة مشتركة. تحقق من تفعيل المشاركة واختيار الطابعة في إعدادات الجهاز الآخر؛ وقد تكون الطابعة غير مثبتة محلياً.' : 'لا توجد أجهزة متصلة أو مكتشفة حالياً؛ افحص حالة اكتشاف LAN أعلاه.';
  $('monitorPrinters').innerHTML = rows.length ? rows.join('') : `<span class="monitor-empty">${escapeHtml(empty)}</span>`;
}
function refreshSharedPrinterDirectory(force = false) {
  if (windowInfo.role !== 'monitor' || typeof pendingPrintListRequests === 'undefined') return;
  if (!force && Date.now() - printerDirectoryLastRefresh < 15000) return;
  printerDirectoryLastRefresh = Date.now();
  const users = monitorOnlineUsers();
  const onlineIds = new Set(users.filter(user => user.connected).map(user => user.clientId));
  for (const id of sharedPrinterDirectory.keys()) if (!onlineIds.has(id)) { sharedPrinterDirectory.delete(id); sharedPrinterStates.delete(id); }
  for (const user of users) {
    const transport = connectionMode === 'direct' ? directPeerTransport(user.clientId) : socket;
    if (!transport?.connected) continue;
    sharedPrinterStates.set(user.clientId, 'loading');
    const requestId = `directory-${windowInfo.id}-${user.clientId}-${Date.now()}`;
    const timer = setTimeout(() => { pendingPrintListRequests.delete(requestId); sharedPrinterDirectory.set(user.clientId, []); sharedPrinterStates.set(user.clientId, 'timeout'); renderMonitorPrinters(); }, 10000);
    pendingPrintListRequests.set(requestId, printers => { clearTimeout(timer); pendingPrintListRequests.delete(requestId); sharedPrinterDirectory.set(user.clientId, printers || []); sharedPrinterStates.set(user.clientId, 'ready'); renderMonitorMembers(); renderMonitorPrinters(); });
    transport.emit('print-list-request', { targetClientId: user.clientId, requestId });
  }
  renderMonitorPrinters();
}
function renderChatOptions() {
  const select = $('chatSelect');
  const selected = currentChat;
  select.innerHTML = '<option value="general">المحادثة العامة</option>' + contacts.filter(contact => contact.clientId !== clientId).map(contact => `<option value="user:${escapeHtml(contact.clientId)}">خاص: ${escapeHtml(contact.name)}${contact.online ? '' : ' (غير متصل)'}</option>`).join('') + groups.map(group => `<option value="group:${escapeHtml(group.id)}">مجموعة: ${escapeHtml(group.name)}</option>`).join('');
  if ([...select.options].some(option => option.value === selected)) select.value = selected;
  $('chatList').innerHTML = `<button class="room-item ${currentChat === 'general' ? 'active' : ''}" data-chat="general"><span class="hash">#</span><span>عام</span><span class="online-pill">محلي</span></button>` + contacts.filter(contact => contact.clientId !== clientId).map(contact => `<button class="room-item ${currentChat === `user:${contact.clientId}` ? 'active' : ''}" data-chat="user:${escapeHtml(contact.clientId)}"><span class="avatar">${escapeHtml(contact.name.slice(0,1))}</span><span>${escapeHtml(contact.name)}</span>${contact.online ? '<span class="green-dot"></span>' : '<span class="offline-mark">○</span>'}</button>`).join('') + groups.map(group => `<button class="room-item ${currentChat === `group:${group.id}` ? 'active' : ''}" data-chat="group:${escapeHtml(group.id)}"><span class="hash">#</span><span>${escapeHtml(group.name)}</span></button>`).join('');
  document.querySelectorAll('[data-chat]').forEach(button => button.onclick = () => selectChat(button.dataset.chat));
}
function selectChat(chat) {
  if (olderHistoryRequest) {
    for (const source of olderHistoryRequest.pending) historyCursor(source, olderHistoryRequest.chat).loading = false;
    olderHistoryRequest.pending.clear(); olderHistoryRequest = null;
  }
  currentChat = chat; $('chatSelect').value = chat;
  historyViewEnd = null;
  if (chat === 'general') $('chatTitle').textContent = 'المحادثة العامة';
  else if (chat.startsWith('user:')) $('chatTitle').textContent = `محادثة خاصة · ${contacts.find(item => item.clientId === chat.slice(5))?.name || 'مستخدم'}`;
  else $('chatTitle').textContent = `مجموعة · ${groups.find(item => item.id === chat.slice(6))?.name || 'مجموعة'}`;
  renderChatOptions(); renderMessages(); requestChatHistory(chat);
}
const recentSystemSounds = new Map();
function rememberSystemSound(key, now) {
  for (const [seen, time] of recentSystemSounds) if (now - time > 5 * 60 * 1000) recentSystemSounds.delete(seen);
  recentSystemSounds.delete(key);
  while (recentSystemSounds.size >= 128) recentSystemSounds.delete(recentSystemSounds.keys().next().value);
  recentSystemSounds.set(key, now);
}
function handleEvent(event, data, source = socket) {
  switch (event) {
    case 'connect':
      connected = true; connecting = false; window._socketId = data?.id;
      $('connectionText').textContent = connectionMode === 'direct' ? 'متصل مباشرة عبر P2P' : 'متصل بالشبكة المحلية'; $('roomTitle').textContent = connectionMode === 'direct' ? 'شبكة المنشأة المباشرة' : 'غرفة المنشأة';
      if (windowInfo.role === 'monitor') { $('monitorStatusTitle').textContent = 'متصل'; $('monitorStatusText').textContent = connectionMode === 'direct' ? 'اكتشاف أجهزة P2P تلقائي' : 'متصل بغرفة المنشأة'; $('monitorStatus').classList.remove('offline'); }
      break;
    case 'disconnect':
      connected = false; connecting = true; $('connectionText').textContent = 'انقطع الاتصال؛ جارٍ إعادة المحاولة…';
      if (windowInfo.role === 'monitor') { $('monitorStatusTitle').textContent = 'إعادة الاتصال'; $('monitorStatusText').textContent = 'انقطع الاتصال مؤقتاً…'; $('monitorStatus').classList.add('offline'); }
      break;
    case 'connect_error':
      connected = false; $('connectionText').textContent = 'تعذر الاتصال؛ جارٍ إعادة المحاولة…';
      if (windowInfo.role === 'monitor') { $('monitorStatusTitle').textContent = 'بانتظار الشبكة'; $('monitorStatusText').textContent = 'يجري إعادة المحاولة تلقائياً'; $('monitorStatus').classList.add('offline'); }
      break;
    case 'identity': clientId = data.clientId; localStorage.setItem('wasel-client-id', clientId); break;
    case 'contacts': contacts = data || []; if (connectionMode === 'direct') refreshPeerContacts(); else renderChatOptions(); break;
    case 'groups': groups = data; renderChatOptions(); break;
    case 'history': {
      const history = routeHistoryMessages(data || [], source);
      setHistoryCursor(source, '__all__', history); mergeMessages(history); renderMessages(); break;
    }
    case 'history-chat-page': {
      const chat = data?.chat || 'general', history = routeHistoryMessages(data?.messages || [], source);
      setHistoryCursor(source, chat, history); mergeMessages(history);
      if (chat === currentChat) renderMessages();
      break;
    }
    case 'history-older': {
      const chat = data?.chat || currentChat, history = routeHistoryMessages(data?.messages || [], source);
      const cursor = historyCursor(source, chat);
      if (history.length) setHistoryCursor(source, chat, history); else { cursor.loading = false; cursor.hasMore = false; }
      const added = mergeMessages(history.filter(message => messageBelongsFor(message, chat)));
      if (olderHistoryRequest?.chat === chat && olderHistoryRequest.pending.has(source)) {
        olderHistoryRequest.pending.delete(source); olderHistoryRequest.added += added; finishOlderHistory();
      } else if (chat === currentChat) renderMessages();
      break;
    }
    case 'members':
      if (connectionMode !== 'direct') renderMembers(data);
      else if (source === localPeerSocket) {
        localServerMembers = Array.isArray(data) ? data : [];
        for (const member of localServerMembers) {
          if (!member?.clientId || member.clientId === clientId) continue;
          let peer = discoveredPeers.get(member.clientId);
          if (!peer) {
            peer = { clientId: member.clientId, name: member.name || 'مستخدم', address: '', port: 43823, filePort: 43822 };
            discoveredPeers.set(member.clientId, peer);
          }
          peer.name = member.name || peer.name || 'مستخدم'; peer.remoteSessionId = member.id; peer.lastSeen = Date.now();
        }
        renderPeerMembers(); refreshPeerContacts(); renderMonitorPrinters();
      }
      break;
    case 'system-message': {
      addMessage({ type: 'system', text: data.text });
      if (/انضم|غادر/.test(data?.text || '')) {
        const key = data.text, now = Date.now(), previous = recentSystemSounds.get(key) || 0;
        if (windowInfo.role === 'monitor' && now - previous > 1500) playNotification(/انضم/.test(data.text) ? 'join' : 'leave');
        if (windowInfo.role === 'monitor') rememberSystemSound(key, now);
      }
      break;
    }
    case 'chat-message': {
      mergeMessages([data]);
      if (windowInfo.role === 'monitor' && data?.senderClientId !== clientId) playNotification('message');
      if (messageBelongsFor(data, currentChat) && historyViewEnd == null) renderMessages();
      break;
    }
    case 'file-message': {
      const fromPeer = [...peerSockets.values()].find(item => item.socket === source)?.info;
      const file = { type: 'file', ...data };
      if (windowInfo.role === 'monitor' && data?.senderClientId !== clientId) playNotification('message');
      if (connectionMode === 'direct') { file.fileHost = fromPeer?.address || (source === localPeerSocket ? '127.0.0.1' : '127.0.0.1'); file.filePort = fromPeer?.filePort || currentHost?.filePort || 43822; }
      mergeMessages([file]);
      autoSavePrivateAttachment(file);
      if (messageBelongsFor(file, currentChat) && historyViewEnd == null) renderMessages();
      break;
    }
    case 'message-receipt': {
      const ids = Array.isArray(data.ids) ? data.ids : [data.id];
      const missing = new Set(ids.filter(id => id && !messageById.has(id)));
      if (missing.size) for (const message of allMessages) if (missing.delete(message.id)) rememberMessage(message);
      for (const id of ids) {
        const message = messageById.get(id); if (!message) continue;
        const key = data.kind === 'read' ? 'readBy' : 'deliveredTo'; message[key] ||= [];
        if (!message[key].includes(data.clientId)) { message[key].push(data.clientId); updateDeliveryBadge(message); }
      }
      break;
    }
    case 'notice': toast(data); break;
    case 'print-list-request': publishPrinterList(data, source || socket); break;
    case 'print-printers': pendingPrintListRequests.get(data?.requestId)?.(data.printers || []); break;
    case 'print-offer': receivePrintOffer(data, source || socket); break;
    case 'print-result': toast(data?.ok ? `أُرسلت الطباعة: ${data.status || 'إلى Windows'}` : `تعذرت الطباعة: ${data?.status || 'رفض الطلب'}`); break;
    case 'signal': receiveSignal(data, source).catch(error => toast(`تعذر إعداد الاتصال: ${error.message}`)); break;
  }
}
function connect(address, port, filePort = 43822, announce = true) {
  if ((connected || connecting) && currentHost?.address === address && currentHost?.port === port) return;
  socket?.disconnect(); socket = null; connected = false; connecting = false;
  connecting = true;
  currentHost = { address, port, filePort };
  if (announce) appChannel.postMessage({ type: 'connect-host', address, port, filePort, from: windowInfo.id });
  $('connectionText').textContent = `الاتصال بـ ${address}…`;
  if (!window.io) { connecting = false; return toast('ملف الاتصال المحلي غير متوفر؛ أعد تثبيت التطبيق.'); }
  if (socket) { const previous = socket; forgetHistorySource(previous); previous.disconnect(); }
  const transport = socket = window.io(`http://${address}:${port}`, { transports: ['websocket', 'polling'], timeout: 5000, reconnection: true });
  for (const event of ['connect', 'connect_error', 'disconnect', 'identity', 'history', 'history-chat-page', 'history-older', 'members', 'contacts', 'groups', 'system-message', 'chat-message', 'file-message', 'message-receipt', 'signal', 'notice', 'print-list-request', 'print-printers', 'print-offer', 'print-result']) {
    transport.on(event, data => {
      if (event === 'connect') { transport.emit('join', { name: myName, clientId, windowId: windowInfo.id, windowRole: windowInfo.role }); handleEvent(event, { id: transport.id }, transport); requestSourceChatHistory(transport, currentChat); }
      else { if (event === 'disconnect') forgetHistorySource(transport); handleEvent(event, data, transport); }
    });
  }
}
function bindPeerSocket(peerSocket, peer = null, local = false) {
  peerSocket.on('connect', () => {
    if (peer?.clientId) peerConnectErrors.delete(peer.clientId);
    peerSocket.emit('join', { name: myName, clientId, windowId: windowInfo.id, windowRole: windowInfo.role });
    requestSourceChatHistory(peerSocket, currentChat);
    if (local) handleEvent('connect', { id: peerSocket.id }, peerSocket);
    else { refreshPeerContacts(); renderMonitorPrinters(); }
  });
  peerSocket.on('disconnect', () => {
    forgetHistorySource(peerSocket);
    if (local) { localServerMembers = []; handleEvent('disconnect', {}, peerSocket); renderPeerMembers(); }
    else { refreshPeerContacts(); renderMonitorPrinters(); }
  });
  peerSocket.on('connect_error', error => {
    if (local) handleEvent('connect_error', error, peerSocket);
    else { if (peer?.clientId) peerConnectErrors.set(peer.clientId, error?.message || 'تعذر الاتصال'); refreshPeerContacts(); renderMonitorPrinters(); }
  });
  for (const event of ['identity', 'history', 'history-chat-page', 'history-older', 'members', 'contacts', 'groups', 'system-message', 'chat-message', 'file-message', 'message-receipt', 'signal', 'notice', 'print-list-request', 'print-printers', 'print-offer', 'print-result']) {
    peerSocket.on(event, data => {
      if (local) { handleEvent(event, data, peerSocket); return; }
      if (event === 'members') {
        const ownMember = (data || []).find(member => member.clientId === peer.clientId);
        if (ownMember) {
          peer.remoteSessionId = ownMember.id;
          const connection = peerSockets.get(peer.clientId);
          if (connection?.socket === peerSocket) connection.remoteSessionId = ownMember.id;
        }
        refreshPeerMembers();
      } else if (['history', 'history-chat-page', 'history-older', 'chat-message', 'file-message', 'message-receipt', 'signal', 'notice', 'print-list-request', 'print-printers', 'print-offer', 'print-result'].includes(event)) {
        handleEvent(event, data, peerSocket);
      }
    });
  }
}
function connectPeer(peer) {
  if (!p2pActive || connectionMode !== 'direct' || !peer?.clientId || !peer.address || peer.clientId === clientId) return;
  const previous = peerSockets.get(peer.clientId);
  if (previous?.socket.connected) return;
  if (previous && previous.info.address === peer.address && previous.socket.active) return;
  if (previous && Date.now() - (previous.attemptedAt || 0) < 5000) return;
  if (previous) { forgetHistorySource(previous.socket); previous.socket.disconnect(); peerSockets.delete(peer.clientId); }
  const peerSocket = window.io(`http://${peer.address}:${peer.port || 43823}`, { transports: ['websocket', 'polling'], timeout: 5000, reconnection: true });
  peerSockets.set(peer.clientId, { socket: peerSocket, info: peer, remoteSessionId: null, attemptedAt: Date.now() });
  bindPeerSocket(peerSocket, peer, false);
}
async function startPeerMode() {
  if (connectionMode !== 'direct' || !myName.trim()) return;
  try {
    const info = await window.wasel.lanInfo();
    selfFileAddress = info.addresses?.[0] || '127.0.0.1';
    await window.wasel.startPeer(clientId, myName);
    p2pActive = true; currentHost = null;
    if (socket && socket !== localPeerSocket) { socket.disconnect(); socket = null; }
    if (!localPeerSocket) {
      localPeerSocket = window.io('http://127.0.0.1:43823', { transports: ['websocket', 'polling'], timeout: 5000, reconnection: true });
      socket = localPeerSocket; bindPeerSocket(localPeerSocket, null, true);
    } else {
      socket = localPeerSocket;
      if (!localPeerSocket.connected) localPeerSocket.connect();
      else localPeerSocket.emit('update-profile', { name: myName });
    }
    for (const peer of discoveredPeers.values()) connectPeer(peer);
    publishPresenceProfile(); syncProtocolSelector();
    $('createRoom').textContent = '＋ إنشاء غرفة مؤقتة';
    $('connectionText').textContent = 'يتم اكتشاف أجهزة P2P تلقائياً…';
  } catch (error) { p2pActive = false; toast(`تعذر بدء P2P: ${error.message}`); }
}
async function stopPeerMode() {
  p2pActive = false;
  for (const item of peerSockets.values()) { forgetHistorySource(item.socket); item.socket.disconnect(); }
  peerSockets.clear();
  if (localPeerSocket) { const old = localPeerSocket; forgetHistorySource(old); old.disconnect(); if (socket === old) socket = null; localPeerSocket = null; }
  try { await window.wasel.stopPeer(); } catch (_) { }
}
function publishPresenceProfile() {
  if (typeof window.wasel.updateProtocolProfile === 'function') window.wasel.updateProtocolProfile({clientId,name:myName,mode:connectionMode}).catch(()=>{});
}
function syncProtocolSelector() {
  const select=$('connectionModeSelect'); if(!select)return;
  select.value=protocolPolicy==='manual'&&manualProtocolUntil>Date.now()?manualProtocolMode:'auto';
  select.title=protocolPolicy==='manual'?`اختيار يدوي مؤقت حتى ${new Date(manualProtocolUntil).toLocaleTimeString('ar',{hour:'2-digit',minute:'2-digit'})}`:'يختار وضع الاتصال الذي يستخدمه معظم الأجهزة المكتشفة؛ التوافق تقريبي بحسب رسائل UDP المرئية.';
}
function activeProtocolVotes() {
  const now=Date.now(),ttl=Math.max(15000,(appSettings.discoveryIntervalMs||1800)*6),votes=new Map([[clientId,connectionMode]]);
  for(const [id,presence] of discoveredPresence){if(now-(presence.seenAt||0)>ttl)discoveredPresence.delete(id);else votes.set(id,presence.mode);}
  return votes;
}
function evaluateAutoProtocol(force=false) {
  if(protocolPolicy!=='auto')return;
  if(hostMode)return;
  const votes=activeProtocolVotes();let direct=0,host=0;
  for(const mode of votes.values())mode==='host'?host++:direct++;
  let desired;
  if(direct>host)desired='direct';else if(host>direct)desired='host';else {const leader=[...votes.keys()].sort()[0];desired=votes.get(leader)||'direct';}
  if(desired==='host'&&!discoveredRoom&&!hostMode)desired='direct';
  if(desired===connectionMode){autoProtocolCandidate='';autoProtocolCandidateAt=0;syncProtocolSelector();return;}
  if(autoProtocolCandidate!==desired){autoProtocolCandidate=desired;autoProtocolCandidateAt=Date.now();return;}
  if(!force&&Date.now()-autoProtocolCandidateAt<8000)return;
  autoProtocolCandidate='';autoProtocolCandidateAt=0;
  setConnectionMode(desired).catch(error=>toast(`تعذر تطبيق اختيار الاتصال التلقائي: ${error.message}`));
}
async function chooseProtocol(choice,broadcast=true) {
  if(choice==='auto') {
    protocolPolicy='auto';manualProtocolMode='';manualProtocolUntil=0;
    localStorage.setItem('wasel-protocol-policy','auto');localStorage.removeItem('wasel-manual-protocol-mode');localStorage.removeItem('wasel-manual-protocol-until');
    syncProtocolSelector();if(broadcast)appChannel.postMessage({type:'protocol-choice',choice:'auto',from:windowInfo.id});
    evaluateAutoProtocol(true);return;
  }
  if(!['direct','host'].includes(choice))return;
  protocolPolicy='manual';manualProtocolMode=choice;manualProtocolUntil=Date.now()+MANUAL_PROTOCOL_TTL_MS;
  localStorage.setItem('wasel-protocol-policy','manual');localStorage.setItem('wasel-manual-protocol-mode',choice);localStorage.setItem('wasel-manual-protocol-until',String(manualProtocolUntil));
  syncProtocolSelector();
  const applied = await setConnectionMode(choice);
  if (applied && broadcast) appChannel.postMessage({type:'protocol-choice',choice,until:manualProtocolUntil,from:windowInfo.id});
}
window.wasel.onPresenceFound(presence=>{
  if(!presence?.clientId||presence.clientId===clientId||!['direct','host'].includes(presence.mode))return;
  discoveredPresence.set(presence.clientId,{...presence,seenAt:Date.now()});evaluateAutoProtocol();renderMonitorMembers();renderMonitorPrinters();
});
let protocolSwitchInProgress = false;
let queuedConnectionMode = null;
async function waitForSocket(socketToCheck, timeoutMs = 7000) {
  const deadline = Date.now() + timeoutMs;
  while (socketToCheck && Date.now() < deadline) {
    if (socketToCheck.connected) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return Boolean(socketToCheck?.connected);
}
async function waitForDirectReady(localSocket, timeoutMs = 7000, requirePeer = false) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (localSocket?.connected && (!requirePeer || [...discoveredPeers.keys()].some(peerId => peerId !== clientId && directPeerConnected(peerId)))) return true;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  return Boolean(localSocket?.connected && (!requirePeer || [...discoveredPeers.keys()].some(peerId => peerId !== clientId && directPeerConnected(peerId))));
}
async function setConnectionMode(mode, announce = true) {
  if (!['direct', 'host'].includes(mode)) return false;
  if (protocolSwitchInProgress) { queuedConnectionMode = { mode, announce }; return false; }
  if (mode === connectionMode) { publishPresenceProfile(); syncProtocolSelector(); return true; }
  if (callMode || startingCall || acceptingCall) {
    if (protocolPolicy === 'manual') { manualProtocolMode = connectionMode; localStorage.setItem('wasel-manual-protocol-mode', connectionMode); }
    syncProtocolSelector(); toast('سيبقى البروتوكول الحالي أثناء المكالمة؛ أنهِها ثم غيّر الاتصال.'); return false;
  }
  protocolSwitchInProgress = true;
  const previousMode = connectionMode, previousSocket = socket, previousHost = currentHost;
  let nextSocket = null, ready = false;
  try {
    connectionMode = mode; connected = false; connecting = false;
    if (!['workspace', 'private'].includes(windowInfo.role)) currentChat = 'general';
    if (mode === 'direct') {
      // Keep the host socket alive while the local P2P listener is brought up.
      socket = null;
      await startPeerMode();
      nextSocket = localPeerSocket;
      const requirePeer = protocolPolicy === 'auto' && Boolean(previousSocket?.connected);
      ready = await waitForDirectReady(nextSocket, 7000, requirePeer);
      if (!ready) throw new Error(requirePeer ? 'لم يتصل أي جهاز عبر P2P؛ استمر الاتصال السابق' : 'لم يستجب اتصال P2P المحلي');
      if (previousSocket && previousSocket !== nextSocket) previousSocket.disconnect();
      socket = nextSocket; currentHost = null; connecting = false; connected = Boolean(nextSocket.connected);
    } else {
      const target = hostMode ? { address: '127.0.0.1', port: 43821, filePort: 43822 } : discoveredRoom;
      socket = null;
      if (target) {
        connect(target.address, target.port, target.filePort, false);
        nextSocket = socket;
        ready = await waitForSocket(nextSocket);
        if (!ready) throw new Error('تعذر الاتصال بالمضيف؛ استمر اتصال P2P الحالي');
        await stopPeerMode();
        socket = nextSocket; currentHost = { address: target.address, port: target.port, filePort: target.filePort };
        connected = Boolean(nextSocket.connected); connecting = false;
      } else {
        await stopPeerMode();
        socket = null; currentHost = null; connected = false;
        $('createRoom').textContent = '＋ إنشاء غرفة مؤقتة';
        $('connectionText').textContent = 'بانتظار مضيف مؤقت على الشبكة…';
      }
    }
    localStorage.setItem('wasel-connection-mode', mode);
    if (announce) appChannel.postMessage({ type: 'connection-mode', mode, from: windowInfo.id });
    publishPresenceProfile(); syncProtocolSelector(); renderChatOptions(); renderMessages();
    return true;
  } catch (error) {
    if (mode === 'direct') {
      await stopPeerMode();
      socket = previousSocket; currentHost = previousHost; connected = Boolean(previousSocket?.connected);
    } else {
      if (nextSocket && nextSocket !== localPeerSocket) nextSocket.disconnect();
      socket = localPeerSocket || previousSocket; currentHost = previousHost;
      connected = Boolean(socket?.connected); connecting = false;
    }
    connectionMode = previousMode; localStorage.setItem('wasel-connection-mode', previousMode);
    connecting = false;
    if (protocolPolicy === 'manual') { manualProtocolMode = previousMode; localStorage.setItem('wasel-manual-protocol-mode', previousMode); }
    publishPresenceProfile(); syncProtocolSelector();
    const message = `تعذر تبديل البروتوكول؛ أبقينا الاتصال السابق. ${error.message}`;
    $('connectionText').textContent = message; renderChatOptions(); renderMessages();
    if (previousMode === 'direct') renderPeerMembers();
    if (protocolPolicy === 'manual') toast(message);
    return false;
  } finally {
    protocolSwitchInProgress = false;
    const queued = queuedConnectionMode; queuedConnectionMode = null;
    if (queued && queued.mode !== connectionMode) setTimeout(() => setConnectionMode(queued.mode, queued.announce), 0);
  }
}
appChannel.addEventListener('message', event => {
  const data = event.data || {};
  if (data.from === windowInfo.id) return;
  if (data.type === 'connection-mode' && ['direct','host'].includes(data.mode)) setConnectionMode(data.mode, false);
  else if(data.type==='protocol-choice') {
    if(data.choice==='auto'){protocolPolicy='auto';manualProtocolMode='';manualProtocolUntil=0;localStorage.setItem('wasel-protocol-policy','auto');localStorage.removeItem('wasel-manual-protocol-mode');localStorage.removeItem('wasel-manual-protocol-until');syncProtocolSelector();evaluateAutoProtocol(true);}
    else if(['direct','host'].includes(data.choice)){protocolPolicy='manual';manualProtocolMode=data.choice;manualProtocolUntil=Number(data.until)||Date.now()+MANUAL_PROTOCOL_TTL_MS;localStorage.setItem('wasel-protocol-policy','manual');localStorage.setItem('wasel-manual-protocol-mode',manualProtocolMode);localStorage.setItem('wasel-manual-protocol-until',String(manualProtocolUntil));syncProtocolSelector();setConnectionMode(data.choice,false);}
  }
  else if (data.type === 'connect-host' && connectionMode === 'host' && data.address) connect(data.address, Number(data.port) || 43821, Number(data.filePort) || 43822, false);
});
setInterval(()=>{
  if(protocolPolicy==='manual'&&manualProtocolUntil&&Date.now()>=manualProtocolUntil){protocolPolicy='auto';manualProtocolMode='';manualProtocolUntil=0;localStorage.setItem('wasel-protocol-policy','auto');localStorage.removeItem('wasel-manual-protocol-mode');localStorage.removeItem('wasel-manual-protocol-until');syncProtocolSelector();appChannel.postMessage({type:'protocol-choice',choice:'auto',from:windowInfo.id});evaluateAutoProtocol(true);}
  else evaluateAutoProtocol();
},5000);
window.addEventListener('storage', event => {
  if (event.key === 'wasel-connection-mode' && ['direct','host'].includes(event.newValue)) setConnectionMode(event.newValue, false);
  if (event.key === 'wasel-name' && event.newValue) {
    myName = event.newValue;
    publishPresenceProfile();
    if (connectionMode === 'direct') startPeerMode();
    else if (currentHost) connect(currentHost.address,currentHost.port,currentHost.filePort,false);
    else if (discoveredRoom && appSettings.autoConnect) connect(discoveredRoom.address,discoveredRoom.port,discoveredRoom.filePort,false);
  }
});
window.wasel.onRoomFound(room => {
  discoveredRoom = room;
  discoveredRoomLastSeen = Date.now();
  $('detectedRoomText').textContent = `تم العثور على مضيف «${room.name || 'غرفة محلية'}» · ${room.address}:${room.port}`;
  $('connectDetectedBtn').disabled = false;
  if(protocolPolicy==='auto')evaluateAutoProtocol();
  if (connectionMode === 'host' && appSettings.autoConnect && !connected && !connecting && !hostMode) connect(room.address, room.port, room.filePort);
});
window.wasel.onPeerFound(peer => {
  if (!peer.clientId || peer.clientId === clientId) return;
  const old = discoveredPeers.get(peer.clientId);
  const connection = peerSockets.get(peer.clientId);
  if (old && old.address !== peer.address && connection?.socket.connected) peer.address = connection.info.address;
  peer.lastSeen = Date.now(); discoveredPeers.set(peer.clientId, peer);
  if (connectionMode === 'direct' && p2pActive) connectPeer(peer);
  if (connectionMode === 'direct') refreshPeerContacts();
});
setInterval(() => {
  if (purgeExpiredPrivateMessages()) renderMessages();
  const ttl = Math.max(15000, (appSettings.discoveryIntervalMs || 1800) * 3);
  let changed = false;
  for (const [id, peer] of discoveredPeers) if (Date.now() - (peer.lastSeen || 0) > ttl) {
    const item = peerSockets.get(id);
    if (localServerMembers.some(member => member.clientId === id)) { peer.lastSeen = Date.now(); continue; }
    if (item?.socket.connected) { peer.lastSeen = Date.now(); continue; }
    if (item?.socket) { forgetHistorySource(item.socket); item.socket.disconnect(); }
    peerSockets.delete(id); discoveredPeers.delete(id); changed = true;
    if (callPeerId === item?.remoteSessionId) closeCall(false);
  }
  if (changed && connectionMode === 'direct') refreshPeerContacts();
  const presenceTtl = Math.max(15000, (appSettings.discoveryIntervalMs || 1800) * 6);
  for (const [id, presence] of discoveredPresence) if (Date.now() - (presence.seenAt || 0) > presenceTtl) { discoveredPresence.delete(id); changed = true; }
  if (discoveredRoom && Date.now() - discoveredRoomLastSeen > presenceTtl) {
    discoveredRoom = null; $('connectDetectedBtn').disabled = true;
    $('detectedRoomText').textContent = 'انتهت صلاحية إعلان المضيف؛ سيُعرض مجدداً عند استقباله على الشبكة.';
    if (connectionMode === 'host' && !connected) $('connectionText').textContent = 'لم يصل إعلان مضيف حديث؛ جارٍ انتظار اكتشافه.';
  }
  if (changed) { renderMonitorMembers(); renderMonitorPrinters(); if (protocolPolicy === 'auto') evaluateAutoProtocol(); }
  if (windowInfo.role === 'monitor' && Date.now() - printerDirectoryLastRefresh >= 15000) refreshSharedPrinterDirectory();
}, 5000);
window.wasel.onRoomStarted(data => {
  hostMode = true;
  hostFileAddress = (data.addresses||[]).find(address=>/^(?:\d{1,3}\.){3}\d{1,3}$/.test(address)&&!address.startsWith('127.'))||'';
  $('roomBanner').classList.remove('hidden');
  $('hostAddress').textContent = `العنوان: ${data.addresses.join(' · ')} — المنفذ ${data.port}`;
  connect('127.0.0.1', data.port, data.filePort);
});
window.wasel.onNotice(message => toast(message));
$('createRoom').onclick = async () => {
  const previousMode = connectionMode;
  if (connectionMode !== 'host' && !(await setConnectionMode('host'))) return;
  const button = $('createRoom');
  socket?.disconnect(); socket = null; connected = false; connecting = false; hostMode = true;
  button.disabled = true; button.textContent = 'جارٍ إنشاء الغرفة…';
  try {
    const result = await window.wasel.startRoom();
    if (!result.ok) { hostMode = false; toast(result.error || 'تعذر إنشاء الغرفة'); button.disabled = false; button.textContent = '＋ إنشاء غرفة جديدة'; if (previousMode === 'direct') await setConnectionMode('direct'); return; }
    button.textContent = 'الغرفة تعمل على هذا الجهاز';
    toast('تم إنشاء الغرفة؛ تأكد من اتصال بقية الأجهزة بالشبكة نفسها.');
  } catch (error) {
    hostMode = false; toast(`تعذر إنشاء الغرفة: ${error.message}`); button.disabled = false; button.textContent = '＋ إنشاء غرفة جديدة'; if (previousMode === 'direct') await setConnectionMode('direct');
  }
};
async function sendText() {
  const input = $('messageInput');
  const text = input.value.trim();
  if (!text || sendingMessage) return;
  if (!connected) return toast('انتظر اتصال الجهاز بالمضيف');
  const target = selectedTarget();
  let transport = socket;
  if (connectionMode === 'direct' && target.toId) transport = directPeerTransport(target.toId);
  if (!transport?.connected) return toast('تعذر الاتصال بالطرف؛ انتظر إعادة اكتشافه.');
  sendingMessage = true; $('sendBtn').disabled = true;
  try {
    await socketAck('chat', { text, ...target }, transport);
    if (input.value.trim() === text) { input.value = ''; input.style.height = 'auto'; }
  } catch (error) {
    toast(`لم يؤكد الجهاز استلام الرسالة؛ بقي النص لإعادة المحاولة. ${error.message}`);
  } finally { sendingMessage = false; $('sendBtn').disabled = false; }
}
function selectedTarget() {
  if (currentChat === 'general') return { channel: 'general' };
  if (currentChat.startsWith('user:')) return { channel: 'direct', toId: currentChat.slice(5) };
  return { channel: 'direct', groupId: currentChat.slice(6) };
}
$('sendBtn').onclick = sendText;
$('messageInput').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); sendText(); }
});
$('messageInput').addEventListener('input', event => {
  event.target.style.height = 'auto'; event.target.style.height = `${Math.min(event.target.scrollHeight, 110)}px`;
});
const transfers = new Map();
let activeUploads = 0, transferRenderTimer = null;
function scheduleTransferRender() { if (transferRenderTimer) return; transferRenderTimer = setTimeout(() => { transferRenderTimer = null; renderTransfers(); }, 120); }
$('attachBtn').onclick = () => $('fileInput').click();
$('folderBtn').onclick = () => $('folderInput').click();
$('fileInput').onchange = event => { queueFiles([...event.target.files]); event.target.value = ''; };
$('folderInput').onchange = event => { queueFiles([...event.target.files], true); event.target.value = ''; };
function queueFiles(files, folder = false, targetOverride = null) {
  if (!files.length) return [];
  const target = targetOverride || selectedTarget();
  if (connectionMode === 'direct' && !target.toId) { toast('في وضع P2P اختر محادثة شخص محدد قبل إرسال ملف أو صورة.'); return []; }
  const jobs=[];
  for (const file of files) {
    if (!file.size) { toast(`تم تجاهل الملف الفارغ: ${file.name}`); continue; }
    if (file.size > MAX_FILE_BYTES) { toast(`تم تجاهل الملف؛ الحد الأقصى 1 غيغابايت: ${file.name}`); continue; }
    const name = folder && file.webkitRelativePath ? file.webkitRelativePath : file.name;
    const job = { id: crypto.randomUUID(), file, name, target, offset: 0, paused: false, canceled: false, state: 'بالانتظار' };
    jobs.push(job); transfers.set(job.id, job); renderTransfers(); runUpload(job);
  }
  return jobs;
}
let recordingRequested = false, voiceRecorder = null, voiceRecorderStream = null, voiceRecorderChunks = [], voiceRecorderTarget = null;
async function beginVoiceRecording() {
  if (voiceRecorder || !recordingRequested) return;
  if (connectionMode === 'direct' && !currentChat.startsWith('user:')) { recordingRequested = false; return toast('اختر محادثة خاصة قبل تسجيل رسالة صوتية في وضع P2P.'); }
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) { recordingRequested = false; return toast('تسجيل الصوت غير مدعوم في إصدار Chromium الحالي.'); }
  voiceRecorderTarget = selectedTarget();
  try {
    voiceRecorderStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    if (!recordingRequested) { voiceRecorderStream.getTracks().forEach(track => track.stop()); voiceRecorderStream = null; return; }
    const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
    const mimeType = candidates.find(type => MediaRecorder.isTypeSupported(type)) || '';
    voiceRecorder = new MediaRecorder(voiceRecorderStream, mimeType ? { mimeType } : undefined);
    voiceRecorderChunks = [];
    voiceRecorder.ondataavailable = event => { if (event.data?.size) voiceRecorderChunks.push(event.data); };
    voiceRecorder.onerror = event => toast(`تعذر تسجيل الصوت: ${event.error?.message || 'خطأ في المسجل'}`);
    voiceRecorder.onstop = () => {
      const type = voiceRecorder?.mimeType || 'audio/webm';
      const extension = type.includes('ogg') ? 'ogg' : type.includes('mp4') ? 'm4a' : 'webm';
      const blob = new Blob(voiceRecorderChunks, { type });
      const file = new File([blob], `voice-note-${Date.now()}.${extension}`, { type });
      voiceRecorderStream?.getTracks().forEach(track => track.stop()); voiceRecorderStream = null; voiceRecorder = null;
      $('voiceRecordBtn').classList.remove('recording'); $('recordingHint').classList.add('hidden');
      if (file.size) queueFiles([file], false, voiceRecorderTarget); else toast('لم يلتقط التسجيل أي صوت.');
      voiceRecorderTarget = null; voiceRecorderChunks = [];
    };
    voiceRecorder.start(500); $('voiceRecordBtn').classList.add('recording'); $('recordingHint').classList.remove('hidden');
    if (!recordingRequested) stopVoiceRecording();
  } catch (error) {
    voiceRecorderStream?.getTracks().forEach(track => track.stop()); voiceRecorderStream = null; voiceRecorder = null; recordingRequested = false;
    toast(`تعذر استخدام الميكروفون: ${error.message}`);
  }
}
function stopVoiceRecording() {
  recordingRequested = false;
  if (voiceRecorder?.state === 'recording') voiceRecorder.stop();
  else if (!voiceRecorder) { voiceRecorderStream?.getTracks().forEach(track => track.stop()); voiceRecorderStream = null; }
}
$('voiceRecordBtn').addEventListener('pointerdown', event => { event.preventDefault(); recordingRequested = true; beginVoiceRecording(); });
window.addEventListener('pointerup', stopVoiceRecording);
window.addEventListener('pointercancel', stopVoiceRecording);
$('voiceRecordBtn').addEventListener('keydown', event => { if ((event.key === ' ' || event.key === 'Enter') && !event.repeat) { event.preventDefault(); recordingRequested = true; beginVoiceRecording(); } });
$('voiceRecordBtn').addEventListener('keyup', event => { if (event.key === ' ' || event.key === 'Enter') stopVoiceRecording(); });
let dragDepth = 0;
document.addEventListener('dragenter', event => { if (event.target.closest?.('[data-printer-id], [data-private-printer-drop]') || ![...(event.dataTransfer?.types || [])].includes('Files')) return; event.preventDefault(); dragDepth++; $('dropOverlay').classList.remove('hidden'); });
document.addEventListener('dragover', event => { if ([...(event.dataTransfer?.types || [])].includes('Files')) event.preventDefault(); });
document.addEventListener('dragleave', event => { if (event.target.closest?.('[data-printer-id], [data-private-printer-drop]') || ![...(event.dataTransfer?.types || [])].includes('Files')) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('dropOverlay').classList.add('hidden'); });
document.addEventListener('drop', event => {
  if (![...(event.dataTransfer?.types || [])].includes('Files')) return;
  event.preventDefault(); dragDepth = 0; $('dropOverlay').classList.add('hidden'); queueFiles([...event.dataTransfer.files]);
});
function renderTransfers() {
  $('transferList').innerHTML = [...transfers.values()].map(job => {
    const percent = job.file.size ? Math.min(100, Math.floor(job.offset * 100 / job.file.size)) : 0;
    return `<div class="transfer-item"><div class="transfer-title"><b>${escapeHtml(job.name)}</b><span>${job.state} · ${percent}%</span><button data-pause="${job.id}" class="call-control">${job.paused ? 'استئناف' : 'إيقاف مؤقت'}</button><button data-cancel="${job.id}" class="call-control">إلغاء</button></div><progress max="100" value="${percent}"></progress></div>`;
  }).join('');
  document.querySelectorAll('[data-pause]').forEach(button => button.onclick = () => { const job = transfers.get(button.dataset.pause); if (job) { job.paused = !job.paused; job.state = job.paused ? 'متوقف مؤقتاً' : 'جارٍ الرفع'; if (!job.paused) { job.resume?.(); job.resume = null; runUpload(job); } renderTransfers(); } });
  document.querySelectorAll('[data-cancel]').forEach(button => button.onclick = () => { const job = transfers.get(button.dataset.cancel); if (job) { job.canceled = true; job.resume?.(); job.waitResolve?.(); job.resume = null; job.waitResolve = null; uploadSocket(job)?.emit('upload-cancel', { transferId: job.id }); transfers.delete(job.id); renderTransfers(); } });
}
function uploadSocket(job) {
  if (connectionMode === 'direct' && job?.target?.toId) return directPeerTransport(job.target.toId);
  return socket;
}
function socketAck(event, payload, transport = socket) {
  return new Promise((resolve, reject) => {
    if (!transport?.connected) return reject(new Error('انقطع الاتصال'));
    const timer = setTimeout(() => reject(new Error('انتهت مهلة انتظار تأكيد الخادم')), 30000);
    transport.emit(event, payload, response => { clearTimeout(timer); if (response?.ok) resolve(response); else reject(new Error(response?.error || 'تعذر إكمال النقل')); });
  });
}
function encodeBase64(bytes) {
  let binary = '';
  for (let start = 0; start < bytes.length; start += 16 * 1024) binary += String.fromCharCode(...bytes.subarray(start, Math.min(start + 16 * 1024, bytes.length)));
  return btoa(binary);
}
async function waitConnected(job) {
  while (!job.canceled && !uploadSocket(job)?.connected) {
    job.state = 'بانتظار الشبكة'; renderTransfers();
    await new Promise(resolve => {
      let finished = false;
      const transport = uploadSocket(job);
      const finish = () => {
        if (finished) return;
        finished = true; clearTimeout(timer); transport?.off('connect', finish);
        if (job.waitResolve === finish) job.waitResolve = null;
        resolve();
      };
      const timer = setTimeout(finish, 3000);
      job.waitResolve = finish;
      if (transport?.connected) finish(); else transport?.once('connect', finish);
    });
  }
}
async function runUpload(job) {
  if (job.running) return;
  if (activeUploads >= 1) { job.state = 'في قائمة الانتظار'; renderTransfers(); return; }
  job.running = true; activeUploads++;
  try {
    while (!job.canceled && job.offset < job.file.size) {
      if (job.paused) { await new Promise(resolve => { job.resume = resolve; }); continue; }
      await waitConnected(job);
      if (job.canceled) break;
      job.state = 'جارٍ الرفع';
      const transport = uploadSocket(job);
      const init = await socketAck('upload-init', { transferId: job.id, name: job.name, mime: (job.file.type || 'application/octet-stream').split(';', 2)[0], size: job.file.size, ...job.target }, transport);
      job.offset = init.offset;
      while (!job.canceled && !job.paused && job.offset < job.file.size) {
        const end = Math.min(job.offset + UPLOAD_CHUNK_BYTES, job.file.size);
        const bytes = new Uint8Array(await job.file.slice(job.offset, end).arrayBuffer());
        const response = await socketAck('upload-chunk', { transferId: job.id, offset: job.offset, data: encodeBase64(bytes) }, transport);
        job.offset = response.offset; scheduleTransferRender();
      }
    }
    if (!job.canceled && job.offset === job.file.size) {
      const completed=await socketAck('upload-complete', { transferId: job.id }, uploadSocket(job)); job.state = 'اكتمل'; renderTransfers();
      if (completed?.fileId && typeof job.onComplete==='function') job.onComplete({id:completed.fileId,name:job.name,size:job.file.size});
      setTimeout(() => { transfers.delete(job.id); renderTransfers(); }, 5000);
    }
  } catch (error) {
    if (!job.canceled) { job.state = 'تعذر النقل — اضغط استئناف'; job.paused = true; toast(error.message); }
  } finally {
    job.running = false; activeUploads = Math.max(0, activeUploads - 1); renderTransfers();
    const next = [...transfers.values()].find(item => !item.running && !item.paused && !item.canceled && item.state === 'في قائمة الانتظار');
    if (next) queueMicrotask(() => runUpload(next));
  }
}
$('chatSelect').onchange = event => selectChat(event.target.value);
$('newGroupBtn').onclick = async () => {
  if (connectionMode === 'direct') return toast('المجموعات تُدار حالياً من وضع المضيف المؤقت؛ المحادثة العامة وP2P الفردي متاحان هنا.');
  if (!connected) return toast('اتصل بالغرفة لإنشاء مجموعة.');
  const eligible = contacts.filter(contact => contact.clientId !== clientId);
  if (!eligible.length) return toast('لا يوجد مستخدمون آخرون معروفون بعد.');
  const choices = eligible.map((item, index) => `${index + 1}. ${item.name}${item.online ? '' : ' (غير متصل)'}`).join('\n');
  const name = await showDialog('إنشاء مجموعة', 'اكتب اسم المجموعة:'); if (!name?.trim()) return;
  const input = await showDialog('أعضاء المجموعة', `أدخل أرقام الأعضاء مفصولة بفواصل:\n${choices}`, { value: eligible.map((_, index) => index + 1).join(',') });
  if (!input) return;
  const members = input.split(',').map(value => eligible[Number(value.trim()) - 1]?.clientId).filter(Boolean);
  socket.emit('create-group', { name, members });
};
$('broadcastBtn').onclick = $('broadcastHere').onclick = async () => {
  const text = await showDialog('رسالة بث للجميع', 'اكتب الرسالة التي ستصل إلى المستخدمين المتصلين في الشبكة:', { multiline: true, confirmText: 'بث الرسالة' });
  if (text?.trim()) {
    try { await socketAck('broadcast', { text: text.trim() }, socket); toast('تم حفظ رسالة البث وإرسالها إلى الأجهزة المتصلة.'); }
    catch (error) { toast(`لم تُرسل رسالة البث: ${error.message}`); }
  }
};
$('searchBtn').onclick = () => { $('searchBar').classList.toggle('hidden'); $('searchInput').focus(); };
$('searchInput').oninput = event => { searchTerm = event.target.value.trim(); renderMessages(); };
$('clearSearch').onclick = () => { $('searchInput').value = ''; searchTerm = ''; renderMessages(); };
$('exportBtn').onclick = () => {
  const rows = allMessages.filter(message => messageBelongs(message));
  const csv = ['"التاريخ","المرسل","النوع","الرسالة/الملف"', ...rows.map(message => [new Date(message.time).toISOString(), message.user || '', message.type || '', message.text || message.name || ''].map(value => `"${String(value).replaceAll('"', '""')}"`).join(','))].join('\r\n');
  const link = document.createElement('a'); link.href = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' })); link.download = `wasel-history-${Date.now()}.csv`; link.click(); URL.revokeObjectURL(link.href);
};
function addVideo(label, stream, local = false, peerId = '') {
  if (!local && peerId && remoteMediaElements.has(peerId)) {
    const existing = remoteMediaElements.get(peerId); existing.srcObject = stream; existing.title = label; requestRemotePlayback(existing, false); return existing;
  }
  const video = document.createElement('video');
  video.autoplay = true; video.playsInline = true; video.muted = local || Boolean(peerId); video.srcObject = stream; video.title = label;
  if (local) video.className = 'local-video';
  if (peerId) { video.dataset.peer = peerId; remoteMediaElements.set(peerId, video); }
  $('videoGrid').append(video);
  if (!local) requestRemotePlayback(video, false);
  return video;
}
const remoteStreams = new Map();
function requestRemotePlayback(element, isAudio) {
  try {
    const result = element.play();
    if (result?.then) result.then(() => { delete element.dataset.playbackBlocked; }).catch(() => {
      element.dataset.playbackBlocked = 'true';
      if (isAudio && $('callStatus')) $('callStatus').textContent = 'المكالمة متصلة؛ انقر داخل النافذة لتفعيل صوت الطرف الآخر.';
    });
  } catch (_) {
    element.dataset.playbackBlocked = 'true';
    if (isAudio && $('callStatus')) $('callStatus').textContent = 'المكالمة متصلة؛ انقر داخل النافذة لتفعيل صوت الطرف الآخر.';
  }
}
document.addEventListener('pointerdown', () => {
  document.querySelectorAll('[data-playback-blocked="true"]').forEach(element => requestRemotePlayback(element, element.tagName === 'AUDIO'));
}, true);
function showCallPanel(mode) {
  callMode = mode;
  remoteMediaElements.clear();
  $('callTitle').textContent = mode === 'video' ? 'مكالمة فيديو' : 'مكالمة صوتية';
  $('callStatus').textContent = 'اتصال محلي مباشر';
  $('callPanel').classList.remove('hidden'); $('videoGrid').innerHTML = '';
  $('cameraBtn').classList.toggle('hidden', mode !== 'video');
  $('muteBtn').textContent = 'كتم الصوت'; $('cameraBtn').textContent = 'إيقاف الكاميرا';
  if (mode === 'video') addVideo('أنت', localStream, true);
}
function onlineCallTargets() {
  if (connectionMode === 'direct') return [...discoveredPeers.values()]
    .filter(peer => peer.clientId !== clientId && directPeerConnected(peer.clientId) && (peer.remoteSessionId || localServerMembers.find(member => member.clientId === peer.clientId)?.id))
    .map(peer => ({ clientId: peer.clientId, name: peer.name || 'مستخدم', id: peer.remoteSessionId || localServerMembers.find(member => member.clientId === peer.clientId)?.id }));
  return currentMembers.filter(user => user.clientId !== clientId).map(user => ({ clientId: user.clientId, name: user.name || 'مستخدم', id: user.id }));
}
function chooseCallRecipients(mode) {
  const targets = onlineCallTargets();
  if (!targets.length) { toast('لا يوجد مستخدمون متصلون يمكن دعوتهم الآن.'); return Promise.resolve(null); }
  return new Promise(resolve => {
    const dialog = document.createElement('dialog'); dialog.className = 'recipient-dialog';
    const form = document.createElement('form'); form.method = 'dialog';
    const heading = document.createElement('h2'); heading.textContent = mode === 'video' ? 'دعوة إلى مكالمة فيديو' : 'دعوة إلى مكالمة صوتية';
    const hint = document.createElement('p'); hint.textContent = connectionMode === 'host' ? 'اختر شخصاً واحداً أو أكثر لإرسال الدعوة.' : 'اختر مشاركاً واحداً للمكالمة المباشرة P2P.';
    const list = document.createElement('div'); list.className = 'recipient-list';
    for (const target of targets) {
      const label = document.createElement('label'); label.className = 'recipient-item';
      const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.value = target.clientId; checkbox.dataset.name = target.name;
      if (connectionMode === 'direct') checkbox.addEventListener('change', () => { if (checkbox.checked) list.querySelectorAll('input').forEach(other => { if (other !== checkbox) other.checked = false; }); });
      const name = document.createElement('span'); name.textContent = target.name;
      label.append(checkbox, name); list.append(label);
    }
    const actions = document.createElement('div'); actions.className = 'recipient-actions';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'call-control'; cancel.textContent = 'إلغاء';
    const invite = document.createElement('button'); invite.type = 'button'; invite.className = 'icon-btn primary'; invite.textContent = 'إرسال الدعوة';
    actions.append(cancel, invite); form.append(heading, hint, list, actions); dialog.append(form); document.body.append(dialog);
    const finish = value => { if (dialog.open) dialog.close(); dialog.remove(); resolve(value); };
    cancel.onclick = () => finish(null);
    invite.onclick = () => {
      const selected = [...list.querySelectorAll('input:checked')].map(input => targets.find(target => target.clientId === input.value)).filter(Boolean);
      if (!selected.length) return toast('اختر مستخدماً واحداً على الأقل.');
      finish(selected);
    };
    dialog.addEventListener('cancel', event => { event.preventDefault(); finish(null); }, { once: true });
    dialog.showModal();
  });
}
async function startCall(mode, initiator = true, incomingTransport = null, selectedTargets = []) {
  if (windowInfo.role !== 'call') return toast('تُدار المكالمات في نافذة الاتصال المستقلة.');
  if (callMode || startingCall) return toast('هناك مكالمة قائمة بالفعل. أنهها قبل بدء مكالمة أخرى.');
  const generation = ++callGeneration;
  startingCall = true;
  try {
    const connectDeadline = Date.now() + 8000;
    while (!connected && Date.now() < connectDeadline) {
      if (connectionMode === 'host' && discoveredRoom && !connecting) connect(discoveredRoom.address,discoveredRoom.port,discoveredRoom.filePort,false);
      await new Promise(resolve => setTimeout(resolve,200));
    }
    if (!connected) return toast('جارٍ تجهيز اتصال الشبكة؛ أعد الدعوة بعد لحظات.');
    let directTarget = null;
    if (connectionMode === 'direct' && initiator) {
      const targetId = selectedTargets[0]?.clientId || (currentChat.startsWith('user:') ? currentChat.slice(5) : '');
      const peer = discoveredPeers.get(targetId);
      if (!directPeerTransport(targetId) && peer) connectPeer(peer);
      const peerDeadline = Date.now() + 8000;
      const remoteSessionId = () => peer?.remoteSessionId || localServerMembers.find(member => member.clientId === targetId)?.id;
      while ((!directPeerTransport(targetId) || !remoteSessionId()) && Date.now() < peerDeadline) await new Promise(resolve => setTimeout(resolve,200));
      const transport = directPeerTransport(targetId);
      if (!transport || !remoteSessionId()) return toast('الطرف لم يكتمل اتصاله بعد؛ انتظر ظهوره متصلاً ثم أعد المحاولة.');
      directTarget = { socket: transport, remoteSessionId: remoteSessionId(), info: { clientId: targetId } };
    }
    if (generation !== callGeneration) return;
    const acquiredStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: mode === 'video' ? { width: { ideal: 640, max: 1280 }, height: { ideal: 360, max: 720 }, frameRate: { ideal: 24, max: 30 } } : false });
    if (generation !== callGeneration) { acquiredStream.getTracks().forEach(track => track.stop()); return; }
    localStream = acquiredStream;
    showCallPanel(mode);
    if (initiator) {
      activeCallId = crypto.randomUUID();
      callOwnerId = window._socketId || null;
      if (connectionMode === 'direct') {
        callTransport = directTarget.socket; callPeerId = directTarget.remoteSessionId; signalSockets.set(directTarget.remoteSessionId, callTransport);
        callTransport.emit('signal', { to: directTarget.remoteSessionId, targetClientId: directTarget.info.clientId, description: { type: 'call-start', mode, callId: activeCallId } });
        makePeer(directTarget.remoteSessionId, true, callTransport);
      } else {
        callTransport = socket;
        socket?.emit('signal', { description: { type: 'call-start', mode, callId: activeCallId }, targetClientIds: selectedTargets.map(target => target.clientId) });
      }
    } else {
      callTransport = incomingTransport || socket;
      activeCallId ||= crypto.randomUUID();
      if (connectionMode === 'direct') {
        for (const [id, packet] of deferredDescriptions) await processDescription(id, packet);
        deferredDescriptions.clear();
      } else {
        callTransport?.emit('signal', { description: { type: 'call-accept', callId: activeCallId } });
      }
    }
  } catch (error) {
    if (generation === callGeneration) {
      localStream?.getTracks().forEach(track => track.stop()); localStream = null;
      toast(`تعذر الوصول إلى الميكروفون/الكاميرا: ${error.message}`);
    }
  } finally { startingCall = false; }
}
$('voiceBtn').onclick = async () => {
  if (windowInfo.role === 'call') { const targets = await chooseCallRecipients('audio'); if (targets?.length) startCall('audio', true, null, targets); }
  else if (['workspace','private'].includes(windowInfo.role)) requestCallWindow('audio', [{ clientId: windowInfo.targetId, name: windowInfo.targetName || 'مستخدم' }]);
  else requestCallWindow('audio', selectedMonitorTargets());
};
$('videoBtn').onclick = async () => {
  if (windowInfo.role === 'call') { const targets = await chooseCallRecipients('video'); if (targets?.length) startCall('video', true, null, targets); }
  else if (['workspace','private'].includes(windowInfo.role)) requestCallWindow('video', [{ clientId: windowInfo.targetId, name: windowInfo.targetName || 'مستخدم' }]);
  else requestCallWindow('video', selectedMonitorTargets());
};
appChannel.addEventListener('message', event => {
  if (windowInfo.role !== 'call' || event.data?.type !== 'start-call') return;
  startCall(event.data.mode === 'video' ? 'video' : 'audio', true, null, Array.isArray(event.data.targets) ? event.data.targets : []);
});
if (windowInfo.role === 'call') appChannel.postMessage({ type: 'call-window-ready' });
$('muteBtn').onclick = () => {
  const tracks = localStream?.getAudioTracks() || [];
  if (!tracks.length) return;
  const enabled = !tracks[0].enabled; tracks.forEach(track => { track.enabled = enabled; });
  $('muteBtn').textContent = enabled ? 'كتم الصوت' : 'تشغيل الميكروفون';
};
$('cameraBtn').onclick = () => {
  const tracks = localStream?.getVideoTracks() || [];
  if (!tracks.length) return;
  const enabled = !tracks[0].enabled; tracks.forEach(track => { track.enabled = enabled; });
  $('cameraBtn').textContent = enabled ? 'إيقاف الكاميرا' : 'تشغيل الكاميرا';
};
function makePeer(id, offer, transport = null) {
  if (!localStream || id === window._socketId) return null;
  let pc = peers.get(id);
  if (pc) return pc;
  pc = new RTCPeerConnection({ iceServers: [] });
  peers.set(id, pc);
  const channel = transport || signalSockets.get(id) || socket;
  signalSockets.set(id, channel);
  localStream.getTracks().forEach(track => pc.addTrack(track, localStream));
  pc.onicecandidate = event => { if (event.candidate && activeCallId) channel?.emit('signal', { to: id, callId: activeCallId, candidate: event.candidate }); };
  pc.ontrack = event => {
    let stream = remoteStreams.get(id);
    if (!stream) { stream = event.streams?.[0] || new MediaStream(); remoteStreams.set(id, stream); }
    if (!stream.getTracks().some(track => track.id === event.track.id)) stream.addTrack(event.track);
    if (event.track.kind === 'audio') {
      let audio = document.querySelector(`audio[data-peer="${CSS.escape(String(id))}"]`);
      if (!audio) { audio = document.createElement('audio'); audio.autoplay = true; audio.dataset.peer = id; $('audioNodes').append(audio); }
      audio.srcObject = new MediaStream([event.track]);
      requestRemotePlayback(audio, true);
      event.track.onunmute = () => requestRemotePlayback(audio, true);
    } else if (event.track.kind === 'video') {
      const peer = [...discoveredPeers.values()].find(item => item.remoteSessionId === id);
      const member = currentMembers.find(item => item.id === id);
      const video = addVideo(peer?.name || member?.name || 'مشارك', stream, false, id);
      event.track.onunmute = () => requestRemotePlayback(video, false);
    }
  };
  pc.oniceconnectionstatechange = () => {
    if (pc.iceConnectionState === 'failed') {
      $('callStatus').textContent = 'تعذر وصول الوسائط للطرف الآخر عبر الشبكة المحلية.';
      toast('لم يكتمل مسار الفيديو/الصوت. تأكد أن الجهازين على شبكة تسمح باتصالات UDP بينهما.');
    } else if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
      $('callStatus').textContent = 'تم ربط الوسائط بالطرف الآخر';
    }
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected' && pc.iceConnectionState !== 'failed') $('callStatus').textContent = 'اتصال الفيديو والصوت نشط';
    if (pc.connectionState === 'failed') toast('تعذر إنشاء اتصال مباشر؛ تحقق من السماح بحركة UDP بين الأجهزة.');
  };
  if (offer) pc.createOffer().then(description => pc.setLocalDescription(description)).then(() => {
    channel?.emit('signal', { to: id, callId: activeCallId, description: pc.localDescription });
  }).catch(error => toast(`تعذر بدء الاتصال: ${error.message}`));
  return pc;
}
function removeCallPeer(id) {
  const pc = peers.get(id); if (pc) { pc.close(); peers.delete(id); }
  deferredDescriptions.delete(id); deferredCandidates.delete(id); signalSockets.delete(id);
  remoteStreams.delete(id);
  remoteMediaElements.delete(id);
  document.querySelectorAll(`[data-peer="${CSS.escape(String(id))}"]`).forEach(node => node.remove());
}
async function processDescription(id, packet) {
  const generation = callGeneration;
  const pc = makePeer(id, false);
  if (!pc) { deferredDescriptions.set(id, packet); return; }
    await pc.setRemoteDescription(packet.description);
  if (generation !== callGeneration || peers.get(id) !== pc) return;
  const candidates = deferredCandidates.get(id) || [];
  for (const candidate of candidates) await pc.addIceCandidate(candidate).catch(() => {});
  deferredCandidates.delete(id);
  if (packet.description.type === 'offer') {
    const answer = await pc.createAnswer();
    if (generation !== callGeneration || peers.get(id) !== pc) return;
    await pc.setLocalDescription(answer);
    if (generation !== callGeneration || peers.get(id) !== pc) return;
    (signalSockets.get(id) || socket)?.emit('signal', { to: id, callId: activeCallId, description: pc.localDescription });
  }
}
async function receiveSignal(packet, source = socket) {
  const receiveGeneration = callGeneration;
  if (packet.from) { signalSockets.set(packet.from, source); if (connectionMode === 'direct' && packet.description?.type === 'call-start') callPeerId = packet.from; }
  const signalType = packet.description?.type;
  const signalCallId = packet.description?.callId || packet.callId;
  if (signalType !== 'call-start' && signalCallId && signalCallId !== activeCallId) return;
  if (!activeCallId && (packet.candidate || (packet.description && signalType !== 'call-start'))) return;
  if (packet.description?.type === 'call-busy' || packet.description?.type === 'call-decline') {
    if (windowInfo.role === 'call') {
      const busy = packet.description.type === 'call-busy';
      toast(busy ? 'المستخدم مشغول في مكالمة أخرى.' : 'رفض المستخدم دعوة المكالمة.');
      if (connectionMode === 'direct') closeCall(false);
    }
    return;
  }
  if (packet.description?.type === 'call-end-all') { closeCall(false); toast('انتهت المكالمة.'); return; }
  if (packet.description?.type === 'call-end') {
    const id = packet.from; removeCallPeer(id);
    if (connectionMode === 'direct' && (!peers.size || callPeerId === id)) closeCall(false);
    else if (connectionMode === 'host' && callOwnerId === id) closeCall(false);
    return;
  }
  if (packet.description?.type === 'call-roster') {
    if (!localStream || connectionMode !== 'host' || (packet.description.callId && packet.description.callId !== activeCallId)) return;
    const participants = packet.description.participants || [];
    const expected = new Set(participants.filter(id => typeof id === 'string' && id !== window._socketId));
    for (const id of peers.keys()) if (!expected.has(id)) removeCallPeer(id);
    for (const entry of participants) {
      const id = typeof entry === 'string' ? entry : '';
      if (!id || id === window._socketId || peers.has(id)) continue;
      const initiate = String(window._socketId).localeCompare(id) < 0;
      makePeer(id, initiate, source);
    }
    $('callStatus').textContent = `${participants.length} مشاركون · اتصال مباشر داخل الشبكة`;
    return;
  }
  if (packet.description?.type === 'call-start') {
    if (windowInfo.role !== 'call') return;
    if (localStream || callMode || startingCall || acceptingCall) {
      source?.emit('signal', { to: packet.from, description: { type: 'call-busy', callId: packet.description.callId || '' } });
      return;
    }
    acceptingCall = true;
    const invitationCallId = packet.description.callId || crypto.randomUUID();
    activeCallId = invitationCallId;
    const invitationGeneration = callGeneration;
    window.wasel.showWindow().catch(() => {});
    appChannel.postMessage({ type: 'call-ringing', name: contacts.find(item => item.clientId === packet.description.senderClientId)?.name || 'مستخدم' });
    playNotification('call');
    try {
      const mode = packet.description.mode === 'video' ? 'video' : 'audio';
      callOwnerId = packet.from;
      const accepted = await showDialog(mode === 'video' ? 'دعوة لمكالمة فيديو' : 'دعوة لمكالمة صوتية', 'هل تريد الانضمام إلى المكالمة المحلية؟', { yesNo: true });
      if (invitationGeneration !== callGeneration || activeCallId !== invitationCallId) return;
      if (accepted) await startCall(mode, false, source);
      else { source?.emit('signal', { to: packet.from, description: { type: 'call-decline', callId: invitationCallId } }); callOwnerId = null; callPeerId = null; activeCallId = null; window.wasel.hideWindow().catch(() => {}); }
    } finally { acceptingCall = false; }
    return;
  }
  if (packet.description) {
    if (!localStream) { deferredDescriptions.set(packet.from, packet); return; }
    await processDescription(packet.from, packet);
    if (receiveGeneration !== callGeneration) return;
  }
  if (packet.candidate) {
    const pc = peers.get(packet.from);
    if (!pc?.remoteDescription) {
      const list = deferredCandidates.get(packet.from) || []; list.push(packet.candidate); deferredCandidates.set(packet.from, list);
    } else await pc.addIceCandidate(packet.candidate).catch(() => {});
  }
}
 $('endCall').onclick = () => closeCall();
function closeCall(notify = true) {
  const endedCallId = activeCallId;
  callGeneration++;
  if (notify && callMode) {
    if (connectionMode === 'host' && callOwnerId === window._socketId) (callTransport || socket)?.emit('signal', { description: { type: 'call-end-all', callId: endedCallId } });
    else if (connectionMode === 'host') (callTransport || socket)?.emit('signal', { description: { type: 'call-end', callId: endedCallId } });
    else if (peers.size) for (const [id] of peers) (signalSockets.get(id) || callTransport || socket)?.emit('signal', { to: id, description: { type: 'call-end', callId: endedCallId } });
    else if (callPeerId) (callTransport || socket)?.emit('signal', { to: callPeerId, description: { type: 'call-end', callId: endedCallId } });
  }
  for (const peer of peers.values()) peer.close();
  peers.clear(); deferredDescriptions.clear(); deferredCandidates.clear(); signalSockets.clear(); remoteStreams.clear(); callTransport = null; callPeerId = null; callOwnerId = null; activeCallId = null;
  localStream?.getTracks().forEach(track => track.stop()); localStream = null; callMode = null;
  document.querySelectorAll('#videoGrid video, #audioNodes audio').forEach(element => { try { element.pause(); } catch (_) {} element.srcObject = null; });
  $('callPanel').classList.add('hidden'); $('audioNodes').innerHTML = '';
  $('videoGrid').innerHTML = ''; remoteMediaElements.clear();
  if (windowInfo.role === 'call') window.wasel.hideWindow().catch(() => {});
}
$('endCall').onclick = () => closeCall();
window.closeCallFromNative = () => { closeCall(); window.wasel.hideWindow().catch(() => {}); };
window.addEventListener('beforeunload', () => {
  if (callMode && windowInfo.role === 'call') (callTransport || socket)?.emit('signal', { ...(connectionMode === 'direct' && callPeerId ? { to: callPeerId } : {}), description: { type: 'call-end', callId: activeCallId } });
  socket?.disconnect();
  if (['workspace','private'].includes(windowInfo.role)) window.wasel.unregisterWindow().catch(() => {});
});
function discoveryAge(timestamp) {
  if (!timestamp) return 'لم تُسجل بعد';
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  return seconds < 2 ? 'الآن' : `قبل ${seconds} ث`;
}
async function refreshDiscoveryStatus() {
  try {
    const info = await window.wasel.lanInfo(), state = info.discovery || {}, detail = $('monitorDiscoveryDetails');
    const failures = state.failedAdapters || [];
    let text;
    if (!state.listenerReady) text = `استماع UDP متوقف${state.listenerError ? `: ${state.listenerError}` : ''}`;
    else if (!state.adapterCount) text = 'استماع UDP يعمل، لكن لم تُكتشف بطاقة IPv4؛ تحقق من اتصال الشبكة.';
    else if (!state.senderCount) text = `استماع UDP يعمل، لكن لم تُربط بطاقة بث؛ ${failures.length ? failures[0] : 'تحقق من اختيار بطاقة الشبكة.'}`;
    else text = `UDP يعمل · بث ${state.senderCount}/${state.adapterCount} · إرسال ${discoveryAge(state.lastSendAt)} · استقبال ${discoveryAge(state.lastReceiveAt)}`;
    if (failures.length && state.senderCount) text += ` · فشل ${failures.length} بطاقة`;
    if (state.sendError) text += ` · آخر خطأ إرسال: ${state.sendError}`;
    if (detail) { detail.textContent = text; detail.title = failures.join('\n') || state.listenerError || ''; }
    const settingsDetail = $('networkDiscoveryText');
    if (settingsDetail) settingsDetail.textContent = text;
    if (!connected && !discoveredRoom && info.hostname) $('connectionText').textContent = `بانتظار مضيف على الشبكة · ${info.hostname}`;
  } catch (error) {
    if ($('monitorDiscoveryDetails')) $('monitorDiscoveryDetails').textContent = `تعذر قراءة حالة اكتشاف LAN: ${error.message}`;
  }
}
refreshDiscoveryStatus();
setInterval(refreshDiscoveryStatus, 10000);

function applyTheme(theme) {
  const resolved = theme === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : theme;
  document.documentElement.dataset.theme = resolved;
}
function renderNetworkSettings(view) {
  networkSettingsView = view;
  const select = $('networkInterfaceSelect');
  const previous = appSettings.networkInterface || 'auto';
  select.replaceChildren(new Option('تلقائي — جميع البطاقات', 'auto'));
  for (const adapter of view.adapters || []) {
    const option = new Option(`${adapter.name} · ${adapter.address}${adapter.mac ? ` · ${adapter.mac}` : ''}`, adapter.id);
    select.add(option);
  }
  select.value = [...select.options].some(option => option.value === previous) ? previous : 'auto';
  updateNetworkSummary();
  $('settingsVersion').textContent = `واصل Java ${view.appVersion || ''} · ${view.hostname || ''}`;
}
function updateNetworkSummary() {
  if (!networkSettingsView) return;
  const selected = $('networkInterfaceSelect').value;
  const adapters = networkSettingsView.adapters || [];
  const shown = selected === 'auto' ? adapters : adapters.filter(adapter => adapter.id === selected);
  $('networkInfoText').textContent = shown.length
    ? shown.map(adapter => `${adapter.address}${adapter.netmask ? ` / ${adapter.netmask}` : ''} — ${adapter.name}`).join(' · ')
    : 'لم يتم العثور على بطاقة شبكة IPv4؛ تحقق من اتصال الجهاز بالشبكة.';
}
async function loadSettings(openDialog = false) {
  try {
    const view = await window.wasel.getSettings();
    appSettings = view.settings || appSettings;
    renderNetworkSettings(view);
    $('discoveryIntervalSelect').value = String(appSettings.discoveryIntervalMs || 1800);
    $('autoConnectCheck').checked = appSettings.autoConnect !== false;
    $('openAtLoginCheck').checked = Boolean(appSettings.openAtLogin);
    $('themeSelect').value = appSettings.theme || 'light';
    $('defaultSaveDirectory').value = appSettings.defaultSaveDirectory || '';
    $('soundNotificationsCheck').checked = appSettings.soundNotifications !== false;
    $('sharePrintersCheck').checked = appSettings.sharePrinters === true;
    await refreshLocalPrinters(false);
    const rememberedName = localStorage.getItem('wasel-name');
    $('displayNameInput').value = rememberedName || '';
    flushPendingAutoSaves();
    applyTheme(appSettings.theme || 'light');
    syncProtocolSelector();publishPresenceProfile();
    if (connectionMode === 'direct') startPeerMode();
    if (openDialog) $('settingsDialog').showModal();
    else if (!rememberedName && windowInfo.role === 'monitor') $('settingsDialog').showModal();
    if (['workspace','private'].includes(windowInfo.role)) selectChat(currentChat);
  } catch (error) { toast(`تعذر تحميل الإعدادات: ${error.message}`); }
}
async function refreshLocalPrinters(notify = true) {
  const button = $('refreshLocalPrinters'), list = $('printerList');
  const hadPrinterChoices = Boolean(list?.querySelector('[data-shared-printer]'));
  const shareDraft = $('sharePrintersCheck')?.checked;
  const selectedDraft = new Set([...document.querySelectorAll('[data-shared-printer]:checked')].map(input => input.value));
  if (button) button.disabled = true;
  if (list) list.textContent = 'جارٍ إعادة فحص الطابعات المثبتة في Windows…';
  try {
    printerView = await window.wasel.getPrinters();
    renderPrinterSettings(printerView);
    if (hadPrinterChoices) {
      $('sharePrintersCheck').checked = shareDraft;
      document.querySelectorAll('[data-shared-printer]').forEach(input => { input.checked = selectedDraft.has(input.value); input.disabled = !shareDraft; });
    }
    if (!printerView?.printers?.length) list.textContent = 'لم يعثر Windows على طابعات مثبتة. تحقق من تثبيت برنامج التشغيل أو اتصال الطابعة ثم أعد الفحص.';
    else if (notify) toast(`اكتمل الفحص: عُثر على ${printerView.printers.length} طابعة محلية.`);
  } catch (error) {
    if (list) list.textContent = `فشل فحص الطابعات المحلية: ${error.message}. تحقق من Windows Print Spooler ثم أعد المحاولة.`;
    if (notify) toast(`تعذر فحص الطابعات: ${error.message}`);
  } finally { if (button) button.disabled = false; }
}
$('settingsBtn').onclick = () => loadSettings(true);
$('monitorSettingsBtn').onclick = () => loadSettings(true);
$('refreshLocalPrinters').onclick = () => refreshLocalPrinters(true);
$('monitorOpenMain').onclick = () => openWorkspace('general','المحادثة العامة');
$('monitorAudioCall').onclick = () => requestCallWindow('audio', selectedMonitorTargets());
$('monitorVideoCall').onclick = () => requestCallWindow('video', selectedMonitorTargets());
$('refreshSharedPrinters').onclick = () => { printerDirectoryLastRefresh = 0; refreshSharedPrinterDirectory(true); };
$('connectionModeSelect').onchange = event => chooseProtocol(event.target.value);
$('closeSettingsBtn').onclick = () => $('settingsDialog').close();
$('networkInterfaceSelect').onchange = updateNetworkSummary;
$('saveSettingsBtn').onclick = async () => {
  const name = $('displayNameInput').value.trim().slice(0, 40);
  if (!name) { toast('اكتب الاسم الذي سيظهر للآخرين.'); $('displayNameInput').focus(); return; }
  const previousAutoConnect = appSettings.autoConnect;
  const next = {
    networkInterface: $('networkInterfaceSelect').value,
    discoveryIntervalMs: Number($('discoveryIntervalSelect').value),
    autoConnect: $('autoConnectCheck').checked,
    openAtLogin: $('openAtLoginCheck').checked,
    theme: $('themeSelect').value,
    defaultSaveDirectory: $('defaultSaveDirectory').value.trim(),
    soundNotifications: $('soundNotificationsCheck').checked,
    sharePrinters: $('sharePrintersCheck').checked,
    sharedPrinterIds: [...document.querySelectorAll('[data-shared-printer]:checked')].map(input => input.value)
  };
  $('saveSettingsBtn').disabled = true;
  try {
    const view = await window.wasel.saveSettings(next);
    appSettings = view.settings;
    flushPendingAutoSaves();
    localStorage.setItem('wasel-name', name); myName = name;
    if (connectionMode === 'direct') {
      if (p2pActive) for (const item of peerSockets.values()) if (item.socket.connected) item.socket.emit('update-profile', { name });
      startPeerMode();
    } else if (connected) socket.emit('update-profile', { name });
    publishPresenceProfile();
    renderNetworkSettings(view); applyTheme(appSettings.theme);
    printerView = await window.wasel.getPrinters(); renderPrinterSettings(printerView);
    $('settingsDialog').close(); toast('تم حفظ إعدادات هذا الجهاز.');
    if (appSettings.autoConnect && !previousAutoConnect && discoveredRoom && !connected && !connecting) connect(discoveredRoom.address, discoveredRoom.port, discoveredRoom.filePort);
  } catch (error) { toast(`تعذر حفظ الإعدادات: ${error.message}`); }
  finally { $('saveSettingsBtn').disabled = false; }
};
$('connectDetectedBtn').onclick = () => {
  if (!discoveredRoom) return toast('لم يُكتشف مضيف بعد.');
  chooseProtocol('host').then(() => connect(discoveredRoom.address, discoveredRoom.port, discoveredRoom.filePort));
};
$('connectHostBtn').onclick = () => {
  const address = $('manualHostInput').value.trim();
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address) || address.split('.').some(octet => Number(octet) > 255)) return toast('أدخل عنوان IPv4 صحيحاً للمضيف.');
  chooseProtocol('host').then(() => connect(address, 43821, 43822));
};
$('copyLocalIpBtn').onclick = async () => {
  const text = $('networkInfoText').textContent;
  const address = text.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/)?.[0];
  if (!address) return toast('لا يوجد عنوان IP متاح للنسخ.');
  try { await navigator.clipboard.writeText(address); toast(`تم نسخ ${address}`); }
  catch (_) { $('manualHostInput').value = address; $('manualHostInput').focus(); toast('نُقل عنوان IP إلى خانة الاتصال اليدوي.'); }
};
$('themeSelect').onchange = event => applyTheme(event.target.value);
$('chooseSaveDirectoryBtn').onclick = async () => {
  try {
    const result = await window.wasel.chooseSaveDirectory();
    if (result.path) $('defaultSaveDirectory').value = result.path;
  } catch (error) { toast(`تعذر اختيار مجلد الحفظ: ${error.message}`); }
};
window.wasel.onSettingsUpdated(view => { appSettings = view.settings || appSettings; renderNetworkSettings(view); applyTheme(appSettings.theme); });
loadSettings(false);
