const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const routing = require('../java-app/src/main/resources/public/network-routing');

const rendererPath = path.join(__dirname, '../java-app/src/main/resources/public/renderer.js');
const serverPath = path.join(__dirname, '../java-app/src/main/java/com/wasel/LanRoomServer.java');
const indexPath = path.join(__dirname, '../java-app/src/main/resources/public/index.html');
const printerPath = path.join(__dirname, '../java-app/src/main/resources/public/printer-ui.js');

test('prefers an active outgoing P2P socket when both directions are available', () => {
  const outgoing = { connected: true, label: 'outgoing' };
  const local = { connected: true, label: 'local' };
  const peers = new Map([['peer-1', { socket: outgoing }]]);
  assert.equal(routing.directPeerTransport('peer-1', peers, local, [{ clientId: 'peer-1' }]), outgoing);
});

test('uses the local server for a peer that connected inbound when no outgoing socket exists', () => {
  const local = { connected: true, label: 'local' };
  assert.equal(routing.directPeerTransport('peer-1', new Map(), local, [{ clientId: 'peer-1', id: 'session-1' }]), local);
});

test('does not treat a merely discovered peer as connected', () => {
  const local = { connected: true };
  assert.equal(routing.directPeerTransport('peer-1', new Map(), local, []), null);
  assert.equal(routing.directPeerTransport('peer-1', new Map(), { connected: false }, [{ clientId: 'peer-1' }]), null);
});

test('P2P member updates feed the common route used for messaging and printing', () => {
  const renderer = fs.readFileSync(rendererPath, 'utf8');
  const index = fs.readFileSync(indexPath, 'utf8');
  const printer = fs.readFileSync(printerPath, 'utf8');
  assert.match(index, /network-routing\.js.*renderer\.js/);
  assert.match(renderer, /localServerMembers = Array\.isArray\(data\)/);
  assert.match(renderer, /transport = directPeerTransport\(target\.toId\)/);
  assert.match(renderer, /return directPeerTransport\(job\.target\.toId\)/);
  assert.match(printer, /directPeerConnected\(peer\.clientId\)/);
  assert.match(printer, /connectionMode==='direct' \? directPeerTransport\(targetId\) : socket/);
  assert.match(renderer, /directPeerConnected\(peer\.clientId\)/);
  assert.match(renderer, /localServerMembers\.some\(member => member\.clientId === id\)/);
});

test('chat keeps the draft until the server acknowledges acceptance', () => {
  const renderer = fs.readFileSync(rendererPath, 'utf8');
  assert.match(renderer, /await socketAck\('chat', \{ text, \.\.\.target \}, transport\)/);
  assert.match(renderer, /if \(input\.value\.trim\(\) === text\) \{ input\.value = ''/);
  assert.match(renderer, /لم يؤكد الجهاز استلام الرسالة؛ بقي النص لإعادة المحاولة/);
});

test('direct P2P starts even when no display name is stored yet', () => {
  const renderer = fs.readFileSync(rendererPath, 'utf8');
  assert.match(renderer, /if \(connectionMode === 'direct'\) startPeerMode\(\)/);
  assert.doesNotMatch(renderer, /if \(rememberedName && connectionMode === 'direct'\) startPeerMode\(\)/);
});

test('protocol changes wait for the replacement socket and defer during calls', () => {
  const renderer = fs.readFileSync(rendererPath, 'utf8');
  const start = renderer.indexOf('async function setConnectionMode(mode, announce = true)');
  const end = renderer.indexOf("appChannel.addEventListener('message'", start);
  const transition = renderer.slice(start, end);
  assert.match(transition, /if \(callMode \|\| startingCall \|\| acceptingCall\)/);
  assert.match(transition, /ready = await waitForDirectReady\(nextSocket, 7000, requirePeer\)/);
  assert.match(transition, /ready = await waitForSocket\(nextSocket\)/);
  assert.ok(transition.indexOf('ready = await waitForDirectReady(nextSocket, 7000, requirePeer)') < transition.indexOf('previousSocket.disconnect()'));
  assert.ok(transition.indexOf('ready = await waitForSocket(nextSocket)') < transition.indexOf('await stopPeerMode()'));
  assert.match(transition, /if \(!ready\) throw new Error\('تعذر الاتصال بالمضيف؛ استمر اتصال P2P الحالي'\)/);
  assert.match(transition, /waitForDirectReady\(nextSocket, 7000, requirePeer\)/);
  assert.match(transition, /queuedConnectionMode = \{ mode, announce \}/);
});

test('chat and broadcast handlers acknowledge server-side acceptance or rejection', () => {
  const server = fs.readFileSync(serverPath, 'utf8');
  assert.match(server, /addEventListener\("chat", Map\.class, \(client, data, ack\) -> chat\(client, json\(data\), ack\)\)/);
  assert.match(server, /addEventListener\("broadcast", Map\.class, \(client, data, ack\) -> broadcast\(client, json\(data\), ack\)\)/);
  assert.match(server, /acknowledge\(ack, true, "", "messageId"/);
});
