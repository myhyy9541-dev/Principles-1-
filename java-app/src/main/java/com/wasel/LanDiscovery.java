package com.wasel;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;

public final class LanDiscovery implements AutoCloseable {
    public static final int DISCOVERY_PORT = 43820;
    public static final int SOCKET_PORT = 43821;
    public static final int FILE_PORT = 43822;
    public static final int PEER_PORT = 43823;
    public static final String PROTOCOL = "wasel-lan-java-v1";
    public static final String PEER_PROTOCOL = "wasel-lan-p2p-v1";
    public static final String PRESENCE_PROTOCOL = "wasel-lan-presence-v1";
    private static final Gson GSON = new Gson();
    private final Consumer<JsonObject> roomFound;
    private final Consumer<JsonObject> peerFound;
    private final Consumer<JsonObject> presenceFound;
    private final String hostname;
    private final AtomicBoolean closed = new AtomicBoolean();
    private final ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor(r -> { Thread t = new Thread(r, "wasel-discovery-sender"); t.setDaemon(true); return t; });
    private volatile SettingsStore.Settings settings;
    private volatile boolean hosting;
    private volatile boolean peerEnabled;
    private volatile String peerClientId = "";
    private volatile String peerName = "";
    private volatile String presenceClientId = "";
    private volatile String presenceName = "";
    private volatile String presenceMode = "direct";
    private volatile DatagramSocket socket;
    private volatile List<BroadcastSender> broadcastSenders = List.of();
    private volatile Thread listenerThread;
    private volatile ScheduledFuture<?> announcementTask;
    private volatile String broadcastAddress = "255.255.255.255";
    private volatile String bindAddress = "0.0.0.0";
    private volatile String adapterSignature = "";
    private volatile long lastSocketStartAt, lastSendAt, lastReceiveAt;
    private volatile String listenerError = "", lastSendError = "";
    private volatile List<String> failedAdapterBindings = List.of();

    private record BroadcastSender(DatagramSocket socket, String broadcastAddress) { }

    public LanDiscovery(String hostname, SettingsStore.Settings initial, Consumer<JsonObject> roomFound, Consumer<JsonObject> peerFound) {
        this(hostname, initial, roomFound, peerFound, ignored -> { });
    }
    public LanDiscovery(String hostname, SettingsStore.Settings initial, Consumer<JsonObject> roomFound, Consumer<JsonObject> peerFound, Consumer<JsonObject> presenceFound) {
        this.hostname = hostname; this.settings = initial; this.roomFound = roomFound; this.peerFound = peerFound; this.presenceFound = presenceFound;
        startSocket(); restartAnnouncements();
        scheduler.scheduleWithFixedDelay(this::refreshNetworkInterfaces, 10, 10, TimeUnit.SECONDS);
    }

    public synchronized void updateSettings(SettingsStore.Settings next) {
        this.settings = next; startSocket(); restartAnnouncements();
    }
    public void setHosting(boolean active) { hosting = active; if (active) sendAnnouncement(); }
    public void setPeerProfile(String clientId, String name, boolean enabled) {
        peerClientId = clientId == null ? "" : clientId;
        peerName = name == null ? "" : name;
        peerEnabled = enabled;
        if (enabled) sendAnnouncement();
    }
    public void setProtocolProfile(String clientId, String name, String mode) {
        presenceClientId = clientId == null ? "" : clientId;
        presenceName = name == null ? "" : name;
        presenceMode = "host".equals(mode) ? "host" : "direct";
        sendAnnouncement();
    }

    private synchronized void startSocket() {
        if (closed.get()) return;
        if (socket != null) socket.close();
        for (BroadcastSender sender : broadcastSenders) sender.socket().close();
        broadcastSenders = List.of();
        List<SettingsStore.Adapter> adapters = SettingsStore.adapters();
        adapterSignature = networkSignature(settings, adapters);
        lastSocketStartAt = System.currentTimeMillis();
        SettingsStore.Adapter selected = adapters.stream().filter(a -> a.id.equals(settings.networkInterface)).findFirst().orElse(null);
        bindAddress = selected == null ? "0.0.0.0" : selected.address;
        List<SettingsStore.Adapter> targets = discoveryTargets(settings, adapters);
        broadcastAddress = targets.isEmpty() ? "255.255.255.255" : targets.get(0).broadcast;
        List<BroadcastSender> senders = new ArrayList<>();
        List<String> failures = new ArrayList<>();
        for (SettingsStore.Adapter adapter : targets) {
            DatagramSocket sender = null;
            try {
                sender = new DatagramSocket(null); sender.setReuseAddress(true); sender.setBroadcast(true);
                sender.bind(new InetSocketAddress(InetAddress.getByName(adapter.address), 0));
                senders.add(new BroadcastSender(sender, adapter.broadcast));
            } catch (Exception ex) {
                if (sender != null) sender.close();
                failures.add(adapter.name + " · " + adapter.address + ": " + ex.getMessage());
                System.err.println("Wasel discovery sender could not bind " + adapter.address + ": " + ex.getMessage());
            }
        }
        broadcastSenders = List.copyOf(senders);
        failedAdapterBindings = List.copyOf(failures);
        try {
            DatagramSocket next = new DatagramSocket(null); next.setReuseAddress(true); next.setBroadcast(true);
            next.bind(new InetSocketAddress(InetAddress.getByName(bindAddress), DISCOVERY_PORT));
            socket = next;
            listenerError = "";
            listenerThread = new Thread(() -> listen(next), "wasel-discovery-listener"); listenerThread.setDaemon(true); listenerThread.start();
        } catch (Exception ex) {
            socket = null;
            listenerError = ex.getClass().getSimpleName() + ": " + String.valueOf(ex.getMessage());
            for (BroadcastSender sender : broadcastSenders) sender.socket().close();
            broadcastSenders = List.of();
            System.err.println("Wasel UDP discovery could not bind " + bindAddress + ": " + ex.getMessage());
        }
    }

    static List<SettingsStore.Adapter> discoveryTargets(SettingsStore.Settings settings, List<SettingsStore.Adapter> adapters) {
        SettingsStore.Adapter selected = adapters.stream().filter(adapter -> adapter.id.equals(settings.networkInterface)).findFirst().orElse(null);
        return selected == null ? List.copyOf(adapters) : List.of(selected);
    }

    private static String networkSignature(SettingsStore.Settings settings, List<SettingsStore.Adapter> adapters) {
        StringBuilder value = new StringBuilder(settings.networkInterface).append('|');
        for (SettingsStore.Adapter adapter : adapters) value.append(adapter.id).append('@').append(adapter.address).append('/').append(adapter.broadcast).append(';');
        return value.toString();
    }

    private void refreshNetworkInterfaces() {
        if (closed.get()) return;
        List<SettingsStore.Adapter> adapters = SettingsStore.adapters();
        String signature = networkSignature(settings, adapters);
        long now = System.currentTimeMillis();
        boolean retryFailedSender = !failedAdapterBindings.isEmpty() && now - lastSocketStartAt >= 30_000;
        if (!signature.equals(adapterSignature) || socket == null || socket.isClosed() || retryFailedSender) startSocket();
    }

    public com.google.gson.JsonObject status() {
        com.google.gson.JsonObject result = new com.google.gson.JsonObject();
        result.addProperty("listenerReady", socket != null && !socket.isClosed());
        result.addProperty("adapterCount", SettingsStore.adapters().size());
        result.addProperty("senderCount", broadcastSenders.size());
        result.addProperty("selectedInterface", settings.networkInterface);
        result.addProperty("roomProfileActive", hosting);
        result.addProperty("peerProfileActive", peerEnabled && peerClientId.matches("[A-Za-z0-9_-]{16,80}"));
        result.addProperty("presenceProfileActive", presenceClientId.matches("[A-Za-z0-9_-]{16,80}"));
        result.addProperty("lastSendAt", lastSendAt);
        result.addProperty("lastReceiveAt", lastReceiveAt);
        result.addProperty("listenerError", listenerError);
        result.addProperty("sendError", lastSendError);
        com.google.gson.JsonArray failures = new com.google.gson.JsonArray();
        failedAdapterBindings.forEach(failures::add); result.add("failedAdapters", failures);
        return result;
    }

    private synchronized void restartAnnouncements() {
        if (closed.get()) return;
        if (announcementTask != null) announcementTask.cancel(false);
        announcementTask = scheduler.scheduleWithFixedDelay(this::sendAnnouncement, 0,
                Math.max(SettingsStore.MIN_DISCOVERY_INTERVAL, settings.discoveryIntervalMs), TimeUnit.MILLISECONDS);
    }

    private void listen(DatagramSocket source) {
        byte[] buffer = new byte[2048];
        while (!closed.get() && !source.isClosed()) {
            try {
                DatagramPacket packet = new DatagramPacket(buffer, buffer.length); source.receive(packet);
                JsonObject message = GSON.fromJson(new String(packet.getData(), packet.getOffset(), packet.getLength(), StandardCharsets.UTF_8), JsonObject.class);
                if (message == null) continue;
                String protocol = text(message, "protocol", "");
                String address = packet.getAddress().getHostAddress();
                if (PROTOCOL.equals(protocol) && message.has("port") && message.get("port").getAsInt() == SOCKET_PORT) {
                    if (hosting && SettingsStore.adapters().stream().anyMatch(a -> a.address.equals(address))) continue;
                    lastReceiveAt = System.currentTimeMillis();
                    JsonObject room = new JsonObject(); room.addProperty("address", address); room.addProperty("port", SOCKET_PORT); room.addProperty("filePort", FILE_PORT);
                    room.addProperty("name", text(message, "name", "مضيف محلي")); room.addProperty("hostname", text(message, "hostname", ""));
                    roomFound.accept(room);
                } else if (PEER_PROTOCOL.equals(protocol) && message.has("peerPort") && message.get("peerPort").getAsInt() == PEER_PORT) {
                    String remoteId = text(message, "clientId", "");
                    if (remoteId.isBlank() || remoteId.equals(peerClientId) || SettingsStore.adapters().stream().anyMatch(a -> a.address.equals(address))) continue;
                    lastReceiveAt = System.currentTimeMillis();
                    JsonObject peer = new JsonObject(); peer.addProperty("address", address); peer.addProperty("port", PEER_PORT); peer.addProperty("filePort", FILE_PORT);
                    peer.addProperty("clientId", remoteId); peer.addProperty("name", text(message, "name", "مستخدم")); peer.addProperty("hostname", text(message, "hostname", ""));
                    peerFound.accept(peer);
                } else if (PRESENCE_PROTOCOL.equals(protocol)) {
                    String remoteId = text(message, "clientId", ""), mode = text(message, "mode", "");
                    if (!remoteId.matches("[A-Za-z0-9_-]{16,80}") || remoteId.equals(presenceClientId) || !("direct".equals(mode) || "host".equals(mode))) continue;
                    lastReceiveAt = System.currentTimeMillis();
                    JsonObject presence = new JsonObject(); presence.addProperty("clientId", remoteId); presence.addProperty("name", text(message, "name", "مستخدم"));
                    presence.addProperty("mode", mode); presence.addProperty("address", address); presence.addProperty("seenAt", System.currentTimeMillis());
                    presenceFound.accept(presence);
                }
            } catch (Exception ex) { if (!source.isClosed()) System.err.println("Wasel discovery receive: " + ex.getMessage()); }
        }
    }

    private void sendAnnouncement() {
        DatagramSocket active = socket;
        if (closed.get() || active == null || active.isClosed()) return;
        boolean attempted = false;
        List<String> failures = new ArrayList<>();
        if (hosting) {
            JsonObject room = new JsonObject(); room.addProperty("protocol", PROTOCOL); room.addProperty("port", SOCKET_PORT);
            room.addProperty("filePort", FILE_PORT); room.addProperty("name", hostname); room.addProperty("hostname", hostname);
            attempted = true; announce(active, room, failures);
        }
        if (peerEnabled && peerClientId.matches("[A-Za-z0-9_-]{16,80}")) {
            JsonObject peer = new JsonObject(); peer.addProperty("protocol", PEER_PROTOCOL); peer.addProperty("peerPort", PEER_PORT);
            peer.addProperty("filePort", FILE_PORT); peer.addProperty("clientId", peerClientId); peer.addProperty("name", peerName.isBlank() ? hostname : peerName); peer.addProperty("hostname", hostname);
            attempted = true; announce(active, peer, failures);
        }
        if (presenceClientId.matches("[A-Za-z0-9_-]{16,80}")) {
            JsonObject presence = new JsonObject(); presence.addProperty("protocol", PRESENCE_PROTOCOL); presence.addProperty("clientId", presenceClientId);
            presence.addProperty("name", presenceName.isBlank() ? hostname : presenceName); presence.addProperty("mode", presenceMode);
            attempted = true; announce(active, presence, failures);
        }
        if (attempted && !failures.isEmpty()) {
            lastSendError = String.join("; ", failures);
            System.err.println("Wasel discovery send: " + lastSendError);
        } else if (!attempted) lastSendError = "";
    }

    private void announce(DatagramSocket active, JsonObject message, List<String> failures) {
        try { send(active, message); }
        catch (Exception ex) { failures.add(String.valueOf(ex.getMessage())); }
    }

    private void send(DatagramSocket active, JsonObject message) throws Exception {
        byte[] data = GSON.toJson(message).getBytes(StandardCharsets.UTF_8);
        boolean sent = false;
        for (BroadcastSender sender : broadcastSenders) {
            try {
                sender.socket().send(new DatagramPacket(data, data.length, InetAddress.getByName(sender.broadcastAddress()), DISCOVERY_PORT));
                sent = true;
            } catch (Exception ex) {
                if (!sender.socket().isClosed()) System.err.println("Wasel discovery send on " + sender.broadcastAddress() + ": " + ex.getMessage());
            }
        }
        if (!sent && active != null && !active.isClosed())
            active.send(new DatagramPacket(data, data.length, InetAddress.getByName(broadcastAddress), DISCOVERY_PORT));
        lastSendAt = System.currentTimeMillis(); lastSendError = "";
    }

    public static String text(JsonObject object, String key, String fallback) {
        try { return object.has(key) && !object.get(key).isJsonNull() ? object.get(key).getAsString() : fallback; }
        catch (RuntimeException ex) { return fallback; }
    }

    @Override public synchronized void close() {
        if (!closed.compareAndSet(false, true)) return;
        if (announcementTask != null) announcementTask.cancel(true);
        scheduler.shutdownNow(); if (socket != null) socket.close();
        for (BroadcastSender sender : broadcastSenders) sender.socket().close();
        broadcastSenders = List.of();
        if (listenerThread != null) listenerThread.interrupt();
    }
}
