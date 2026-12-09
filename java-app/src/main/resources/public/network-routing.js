(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WaselNetworkRouting = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  function isConnected(socket) {
    return Boolean(socket && socket.connected);
  }

  function hasInboundPeer(clientId, localServerMembers) {
    return Boolean(clientId && Array.isArray(localServerMembers) &&
      localServerMembers.some(member => member && member.clientId === clientId));
  }

  function directPeerTransport(clientId, peerSockets, localPeerSocket, localServerMembers) {
    const outgoing = peerSockets && peerSockets.get(clientId);
    if (isConnected(outgoing && outgoing.socket)) return outgoing.socket;
    if (isConnected(localPeerSocket) && hasInboundPeer(clientId, localServerMembers)) return localPeerSocket;
    return null;
  }

  return { isConnected, hasInboundPeer, directPeerTransport };
});
