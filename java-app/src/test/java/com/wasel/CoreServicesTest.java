package com.wasel;

import static org.junit.jupiter.api.Assertions.*;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.slf4j.LoggerFactory;

class CoreServicesTest {
    @TempDir Path temp;
    private final List<RoomStore> openStores = new ArrayList<>();

    private RoomStore openStore(Path path) throws IOException {
        RoomStore store = new RoomStore(path); openStores.add(store); return store;
    }
    @AfterEach void closeStores() {
        for (RoomStore store : openStores) store.close();
        openStores.clear();
    }

    @Test void slf4jProviderIsInstalled() {
        assertEquals("org.slf4j.simple.SimpleLoggerFactory", LoggerFactory.getILoggerFactory().getClass().getName());
    }

    @Test void broadcastAddressUsesSubnetMask() {
        assertEquals("192.168.4.255", SettingsStore.broadcastAddress("192.168.4.27", "255.255.255.0"));
        assertEquals("10.1.255.255", SettingsStore.broadcastAddress("10.1.23.4", "255.255.0.0"));
        assertEquals("255.255.255.255", SettingsStore.broadcastAddress("bad", "mask"));
    }

    @Test void autoDiscoveryTargetsAllAdaptersButExplicitSelectionStaysScoped() {
        var wifi = new SettingsStore.Adapter("wifi@192.168.10.4", "Wi-Fi", "192.168.10.4", "255.255.255.0", "", "192.168.10.255");
        var ethernet = new SettingsStore.Adapter("ethernet@10.2.0.4", "Ethernet", "10.2.0.4", "255.255.0.0", "", "10.2.255.255");
        var settings = new SettingsStore.Settings();
        assertEquals(List.of(wifi, ethernet), LanDiscovery.discoveryTargets(settings, List.of(wifi, ethernet)));
        settings.networkInterface = ethernet.id;
        assertEquals(List.of(ethernet), LanDiscovery.discoveryTargets(settings, List.of(wifi, ethernet)));
    }

    @Test void officePreviewRendersDocxXlsxAndPptxAsEscapedLocalHtml() throws Exception {
        Path docx = temp.resolve("sample.docx");
        try (var document = new org.apache.poi.xwpf.usermodel.XWPFDocument(); var output = java.nio.file.Files.newOutputStream(docx)) {
            document.createParagraph().createRun().setText("Office <preview>"); document.write(output);
        }
        String word = OfficePreviewService.render(docx, "sample.docx");
        assertTrue(word.contains("Office &lt;preview&gt;")); assertFalse(word.contains("Office <preview>"));

        Path xlsx = temp.resolve("sample.xlsx");
        try (var workbook = new org.apache.poi.xssf.usermodel.XSSFWorkbook(); var output = java.nio.file.Files.newOutputStream(xlsx)) {
            workbook.createSheet("بيانات").createRow(0).createCell(0).setCellValue("قيمة"); workbook.write(output);
        }
        assertTrue(OfficePreviewService.render(xlsx, "sample.xlsx").contains("قيمة"));

        Path pptx = temp.resolve("sample.pptx");
        try (var deck = new org.apache.poi.xslf.usermodel.XMLSlideShow(); var output = java.nio.file.Files.newOutputStream(pptx)) {
            deck.createSlide().createTextBox().setText("عنوان الشريحة"); deck.write(output);
        }
        String slides = OfficePreviewService.render(pptx, "sample.pptx");
        assertTrue(slides.contains("الشريحة")); assertTrue(slides.contains("عنوان الشريحة"));
        assertFalse(OfficePreviewService.supports("macro.xlsm"));
    }

    @Test void settingsAreNormalizedAndPersisted() throws Exception {
        var file = temp.resolve("settings.json");
        var settings = new SettingsStore.Settings(); settings.discoveryIntervalMs = 250; settings.theme = "malicious"; settings.networkInterface = "missing"; settings.autoConnect = false; settings.soundNotifications = false; settings.sharePrinters = true; settings.sharedPrinterIds = List.of("p-0123456789abcdef01234567", "bad-id", "p-0123456789abcdef01234567");
        var saved = SettingsStore.save(file, settings, List.of());
        assertEquals(SettingsStore.DEFAULT_DISCOVERY_INTERVAL, saved.discoveryIntervalMs);
        assertEquals("light", saved.theme); assertEquals("auto", saved.networkInterface); assertFalse(saved.autoConnect); assertFalse(saved.soundNotifications); assertTrue(saved.sharePrinters); assertEquals(List.of("p-0123456789abcdef01234567"),saved.sharedPrinterIds);
        var loaded = SettingsStore.load(file, List.of()); assertEquals(saved.discoveryIntervalMs, loaded.discoveryIntervalMs);
    }

    @Test void defaultSaveDirectoryIsAbsoluteAndLegacySettingsRemainLoadable() throws Exception {
        var defaults = new SettingsStore.Settings();
        assertEquals(Path.of(System.getProperty("user.home"), "Downloads").toAbsolutePath().normalize().toString(), defaults.defaultSaveDirectory);
        Path file = temp.resolve("settings.json");
        java.nio.file.Files.writeString(file, "{\"networkInterface\":\"auto\",\"theme\":\"dark\"}");
        var legacy = SettingsStore.load(file, List.of());
        assertEquals(defaults.defaultSaveDirectory, legacy.defaultSaveDirectory);

        var updated = new SettingsStore.Settings(); updated.defaultSaveDirectory = "relative-folder/../downloads";
        var saved = SettingsStore.save(file, updated, List.of());
        assertEquals(Path.of("relative-folder/../downloads").toAbsolutePath().normalize().toString(), saved.defaultSaveDirectory);
        updated.defaultSaveDirectory = "  ";
        assertEquals("", SettingsStore.normalize(updated, List.of()).defaultSaveDirectory);
    }

    @Test void printerPermissionIsPersistentScopedAndRevocable() throws Exception {
        Path file=temp.resolve("printer-permissions.json");
        String sender="client_sender_print_0001", other="client_other_print_0002", printer="p-0123456789abcdef01234567", otherPrinter="p-fedcba9876543210fedcba98";
        PrintPermissionStore permissions=new PrintPermissionStore(file);
        assertFalse(permissions.allowed(sender,printer));
        permissions.grant(sender,"مرسل",printer,"طابعة USB");
        assertTrue(permissions.allowed(sender,printer)); assertFalse(permissions.allowed(other,printer)); assertFalse(permissions.allowed(sender,otherPrinter));
        PrintPermissionStore reopened=new PrintPermissionStore(file); assertTrue(reopened.allowed(sender,printer));
        reopened.revoke(sender,printer); assertFalse(new PrintPermissionStore(file).allowed(sender,printer));
    }

    @Test void privateHistoryAndReadReceiptsAreScopedToRecipients() throws Exception {
        RoomStore store = openStore(temp.resolve("room"));
        store.rememberContact("client_sender_00000001", "سارة"); store.rememberContact("client_recipient_0000002", "علي"); store.rememberContact("client_other_000000003", "نور");
        JsonObject message = new JsonObject(); message.addProperty("id", UUID.randomUUID().toString()); message.addProperty("type", "text"); message.addProperty("text", "خاص");
        message.addProperty("senderClientId", "client_sender_00000001"); message.addProperty("channel", "direct"); message.addProperty("toId", "client_recipient_0000002");
        message.add("deliveredTo", new JsonArray()); message.add("readBy", new JsonArray()); store.addMessage(message);
        assertEquals(1, store.historyFor("client_sender_00000001").size());
        assertEquals(1, store.historyFor("client_recipient_0000002").size());
        assertEquals(0, store.historyFor("client_other_000000003").size());
        store.markDeliveredBatch(List.of(message.get("id").getAsString()), "client_recipient_0000002");
        store.markReadBatch(List.of(message.get("id").getAsString()), "client_recipient_0000002");
        JsonObject saved = store.historyFor("client_sender_00000001").get(0).getAsJsonObject();
        assertEquals(1, saved.getAsJsonArray("deliveredTo").size()); assertEquals(1, saved.getAsJsonArray("readBy").size());
        assertEquals(1, store.historyPageForChat("client_recipient_0000002", "user:client_sender_00000001", Long.MAX_VALUE, "\uffff", 200).size());
    }

    @Test void groupsRestrictVisibilityAndFileUploadsEnforceOwner() throws Exception {
        RoomStore store = openStore(temp.resolve("room"));
        String owner = "client_owner_0000000001", member = "client_member_00000002", other = "client_other_000000003";
        store.rememberContact(owner, "أحمد"); store.rememberContact(member, "هند"); store.rememberContact(other, "سعيد");
        JsonObject group = store.createGroup("الفريق", List.of(member), owner);
        String groupId = group.get("id").getAsString();
        assertTrue(store.isGroupMember(groupId, member)); assertFalse(store.isGroupMember(groupId, other));
        String transfer = UUID.randomUUID().toString(); byte[] bytes = "test-file".getBytes(StandardCharsets.UTF_8);
        JsonObject meta = new JsonObject(); meta.addProperty("transferId", transfer); meta.addProperty("name", "folder/test.txt"); meta.addProperty("mime", "text/plain"); meta.addProperty("size", bytes.length); meta.addProperty("channel", "direct"); meta.addProperty("groupId", groupId); meta.addProperty("user", "أحمد");
        assertEquals(0, store.beginUpload(meta, "socket-owner", owner));
        assertThrows(IllegalArgumentException.class, () -> store.appendChunk(transfer, 0, Base64.getEncoder().encodeToString(bytes), other));
        store.appendChunk(transfer, 0, Base64.getEncoder().encodeToString(bytes), owner);
        JsonObject file = store.completeUpload(transfer, owner);
        assertTrue(store.filePath(file.get("id").getAsString()).toFile().isFile());
        assertEquals(1, store.historyFor(member).size()); assertEquals(0, store.historyFor(other).size());
    }

    @Test void largeUploadChunkAndOneGigabyteFileLimitAreAccepted() throws Exception {
        RoomStore store = openStore(temp.resolve("large-room"));
        assertEquals(1024L * 1024 * 1024, RoomStore.MAX_FILE_BYTES);
        assertEquals(10L * 1024 * 1024 * 1024, RoomStore.MAX_STORAGE_BYTES);
        String sender = "client_large_sender_00001";
        byte[] bytes = new byte[RoomStore.MAX_CHUNK_BYTES];
        for (int i = 0; i < bytes.length; i++) bytes[i] = (byte) (i % 251);
        String transfer = UUID.randomUUID().toString();
        JsonObject meta = new JsonObject(); meta.addProperty("transferId", transfer); meta.addProperty("name", "large-chunk.bin"); meta.addProperty("mime", "application/octet-stream"); meta.addProperty("size", bytes.length); meta.addProperty("channel", "general");
        assertEquals(0, store.beginUpload(meta, "large-socket", sender));
        assertEquals(bytes.length, store.appendChunk(transfer, 0, Base64.getEncoder().encodeToString(bytes), sender));
        JsonObject file = store.completeUpload(transfer, sender);
        assertEquals(bytes.length, java.nio.file.Files.size(store.filePath(file.get("id").getAsString())));

        String maximumTransfer = UUID.randomUUID().toString();
        JsonObject maximum = new JsonObject(); maximum.addProperty("transferId", maximumTransfer); maximum.addProperty("name", "large-file.bin"); maximum.addProperty("size", RoomStore.MAX_FILE_BYTES);
        assertEquals(0, store.beginUpload(maximum, "large-socket", sender));
        store.cancelUpload(maximumTransfer, sender);
    }

    @Test void uploadResumesAfterRestartAndCompletionIsIdempotent() throws Exception {
        Path root = temp.resolve("resumable-room"); String sender = "client_resume_sender_0001";
        String transfer = UUID.randomUUID().toString(); byte[] bytes = "resumable-transfer-payload".getBytes(StandardCharsets.UTF_8);
        int split = 9;
        JsonObject meta = new JsonObject(); meta.addProperty("transferId", transfer); meta.addProperty("name", "resume.txt");
        meta.addProperty("mime", "text/plain"); meta.addProperty("size", bytes.length); meta.addProperty("channel", "general");
        RoomStore first = openStore(root); assertEquals(0, first.beginUpload(meta, "first-socket", sender));
        first.appendChunk(transfer, 0, Base64.getEncoder().encodeToString(java.util.Arrays.copyOfRange(bytes, 0, split)), sender);
        first.close();

        RoomStore resumed = openStore(root);
        assertEquals(split, resumed.beginUpload(meta, "new-socket", sender));
        resumed.appendChunk(transfer, split, Base64.getEncoder().encodeToString(java.util.Arrays.copyOfRange(bytes, split, bytes.length)), sender);
        JsonObject completed = resumed.completeUpload(transfer, sender);
        assertEquals(completed.get("id"), resumed.completeUpload(transfer, sender).get("id"));
        assertEquals(1, resumed.historyFor(sender).size());

        resumed.close(); RoomStore reopened = openStore(root);
        assertEquals(bytes.length, reopened.beginUpload(meta, "retry-socket", sender));
        assertEquals(completed.get("id"), reopened.completeUpload(transfer, sender).get("id"));
        assertEquals(1, reopened.historyFor(sender).size());
        assertArrayEquals(bytes, java.nio.file.Files.readAllBytes(reopened.filePath(completed.get("id").getAsString())));
    }

    @Test void storageQuotaCountsActiveReservationsAndStartupDeletesOrphans() throws Exception {
        Path root = temp.resolve("quota-room"); java.nio.file.Files.createDirectories(root.resolve("files"));
        String orphanPart = UUID.randomUUID().toString(), orphanFile = UUID.randomUUID().toString();
        java.nio.file.Files.writeString(root.resolve("files").resolve(orphanPart + ".part"), "orphan");
        java.nio.file.Files.writeString(root.resolve("files").resolve(orphanFile), "orphan");
        RoomStore store = openStore(root);
        assertFalse(java.nio.file.Files.exists(root.resolve("files").resolve(orphanPart + ".part")));
        assertFalse(java.nio.file.Files.exists(root.resolve("files").resolve(orphanFile)));

        String sender = "client_quota_sender_0001"; List<String> transfers = new ArrayList<>();
        for (int i = 0; i < 10; i++) {
            String id = UUID.randomUUID().toString(); transfers.add(id); JsonObject meta = new JsonObject();
            meta.addProperty("transferId", id); meta.addProperty("name", "reserved-" + i + ".bin"); meta.addProperty("size", RoomStore.MAX_FILE_BYTES);
            assertEquals(0, store.beginUpload(meta, "quota-socket", sender));
        }
        JsonObject extra = new JsonObject(); extra.addProperty("transferId", UUID.randomUUID().toString()); extra.addProperty("name", "over-quota.bin"); extra.addProperty("size", 1);
        assertThrows(IllegalArgumentException.class, () -> store.beginUpload(extra, "quota-socket", sender));
        for (String id : transfers) store.cancelUpload(id, sender);
    }

    @Test void oldMessagesWithoutChannelAreMigratedToGeneral() throws Exception {
        Path root = temp.resolve("room"); java.nio.file.Files.createDirectories(root);
        java.nio.file.Files.writeString(root.resolve("history.json"), "[{\"id\":\"old\",\"type\":\"text\",\"text\":\"قديم\"}]");
        RoomStore store = openStore(root);
        assertEquals("general", store.historyFor("any-client").get(0).getAsJsonObject().get("channel").getAsString());
    }

    @Test void directMessageTtlDeletesOnlyExpiredOneToOneMessagesAndTheirFiles() throws Exception {
        Path root = temp.resolve("ttl-room"); RoomStore store = openStore(root);
        long cutoff = 10_000_000L, oldTime = cutoff - 1, newTime = cutoff + 1;
        String sender = "client_ttl_sender_00001", recipient = "client_ttl_recipient_001";
        JsonObject oldDirect = ttlMessage("old-direct", "direct", oldTime, sender, recipient, null);
        JsonObject freshDirect = ttlMessage("fresh-direct", "direct", newTime, sender, recipient, null);
        JsonObject oldGroup = ttlMessage("old-group", "direct", oldTime, sender, recipient, "group-ttl");
        JsonObject oldPublic = ttlMessage("old-public", "general", oldTime, sender, null, null);
        store.addMessages(List.of(oldDirect, freshDirect, oldGroup, oldPublic));

        byte[] fileBytes = "expired direct attachment".getBytes(StandardCharsets.UTF_8);
        String transfer = UUID.randomUUID().toString();
        JsonObject meta = new JsonObject(); meta.addProperty("transferId", transfer); meta.addProperty("name", "expired.txt");
        meta.addProperty("mime", "text/plain"); meta.addProperty("size", fileBytes.length); meta.addProperty("channel", "direct");
        meta.addProperty("toId", recipient);
        store.beginUpload(meta, "ttl-socket", sender); store.appendChunk(transfer, 0, Base64.getEncoder().encodeToString(fileBytes), sender);
        JsonObject file = store.completeUpload(transfer, sender);
        Path blob = store.filePath(file.get("id").getAsString()); assertNotNull(blob);
        file.addProperty("time", oldTime); store.addMessage(file);
        assertEquals(fileBytes.length, store.storedBytes());

        assertEquals(2, store.cleanupExpiredDirectMessages(cutoff));
        assertNull(store.message("old-direct")); assertNotNull(store.message("fresh-direct"));
        assertNotNull(store.message("old-group")); assertNotNull(store.message("old-public"));
        assertNull(store.message(file.get("id").getAsString())); assertFalse(java.nio.file.Files.exists(blob));
        assertEquals(0, store.storedBytes());
        try (var connection = java.sql.DriverManager.getConnection("jdbc:sqlite:" + root.resolve("history.db").toAbsolutePath());
             var query = connection.prepareStatement("SELECT COUNT(*) FROM message_recipients WHERE message_id IN ('old-direct',?)")) {
            query.setString(1, file.get("id").getAsString());
            try (var rows = query.executeQuery()) { assertTrue(rows.next()); assertEquals(0, rows.getInt(1)); }
        }
        assertEquals(0, store.cleanupExpiredDirectMessages(cutoff));
    }

    private static JsonObject ttlMessage(String id, String channel, long time, String sender, String recipient, String groupId) {
        JsonObject message = new JsonObject(); message.addProperty("id", id); message.addProperty("type", "text");
        message.addProperty("text", id); message.addProperty("channel", channel); message.addProperty("time", time);
        message.addProperty("senderClientId", sender);
        if (recipient != null) message.addProperty("toId", recipient);
        if (groupId != null) message.addProperty("groupId", groupId);
        return message;
    }

    @Test void messageHistoryHasNoFiveThousandMessageCapAndLoadsInPages() throws Exception {
        Path root = temp.resolve("unbounded-room"); RoomStore store = openStore(root);
        List<JsonObject> batch = new java.util.ArrayList<>();
        for (int i = 1; i <= 5105; i++) {
            JsonObject message = new JsonObject(); message.addProperty("id", UUID.randomUUID().toString()); message.addProperty("type", "text");
            message.addProperty("text", "رسالة " + i); message.addProperty("channel", "general"); message.addProperty("time", i); batch.add(message);
        }
        store.addMessages(batch);
        assertEquals(5105, store.historyFor("reader").size());
        JsonArray latest = store.historyPageForChat("reader", "general", Long.MAX_VALUE, "\uffff", RoomStore.HISTORY_PAGE_SIZE);
        assertEquals(RoomStore.HISTORY_PAGE_SIZE, latest.size());
        long firstTime = latest.get(0).getAsJsonObject().get("time").getAsLong();
        assertEquals(4906, firstTime);
        JsonArray older = store.historyPageForChat("reader", "general", firstTime, latest.get(0).getAsJsonObject().get("id").getAsString(), RoomStore.HISTORY_PAGE_SIZE);
        assertEquals(RoomStore.HISTORY_PAGE_SIZE, older.size());
        assertTrue(older.get(older.size() - 1).getAsJsonObject().get("time").getAsLong() < firstTime);
        RoomStore reopened = openStore(root);
        assertEquals(5105, reopened.historyFor("reader").size());
    }

    @Test void fileServerStreamsRangesAndRefusesOversizedImagePreview() throws Exception {
        Path root = temp.resolve("file-http-room");
        try (RoomStore store = new RoomStore(root); FileServer server = new FileServer(store, 0)) {
            byte[] content = "0123456789".getBytes(StandardCharsets.UTF_8); String owner = "client_http_sender_00001";
            String transfer = UUID.randomUUID().toString(); JsonObject meta = new JsonObject();
            meta.addProperty("transferId", transfer); meta.addProperty("name", "range-test.txt"); meta.addProperty("mime", "text/plain");
            meta.addProperty("size", content.length); meta.addProperty("channel", "general"); meta.addProperty("user", "مستخدم");
            store.beginUpload(meta, "test-socket", owner); store.appendChunk(transfer, 0, Base64.getEncoder().encodeToString(content), owner);
            JsonObject uploaded = store.completeUpload(transfer, owner); server.start();
            var client = java.net.http.HttpClient.newHttpClient();
            String url = "http://127.0.0.1:" + server.port() + "/api/files/" + uploaded.get("id").getAsString();
            var partial = client.send(java.net.http.HttpRequest.newBuilder(java.net.URI.create(url)).header("Range", "bytes=2-5").GET().build(), java.net.http.HttpResponse.BodyHandlers.ofByteArray());
            assertEquals(206, partial.statusCode()); assertArrayEquals("2345".getBytes(StandardCharsets.UTF_8), partial.body());
            assertEquals("bytes 2-5/10", partial.headers().firstValue("Content-Range").orElse(""));
            var full = client.send(java.net.http.HttpRequest.newBuilder(java.net.URI.create(url)).GET().build(), java.net.http.HttpResponse.BodyHandlers.ofByteArray());
            assertEquals(200, full.statusCode()); assertArrayEquals(content, full.body());
            var textPreview = client.send(java.net.http.HttpRequest.newBuilder(java.net.URI.create(url + "?preview=1")).GET().build(), java.net.http.HttpResponse.BodyHandlers.ofByteArray());
            assertEquals(200, textPreview.statusCode()); assertEquals("text/plain", textPreview.headers().firstValue("Content-Type").orElse(""));
            assertTrue(textPreview.headers().firstValue("Content-Disposition").orElse("").startsWith("inline;"));

            String imageId = UUID.randomUUID().toString(); Path imagePath = root.resolve("files").resolve(imageId); byte[] imageBytes = new byte[]{(byte) 0x89, 'P', 'N', 'G'};
            java.nio.file.Files.write(imagePath, imageBytes); JsonObject previewImageMeta = new JsonObject(); previewImageMeta.addProperty("id", imageId); previewImageMeta.addProperty("type", "file");
            previewImageMeta.addProperty("name", "preview.png"); previewImageMeta.addProperty("mime", "image/png"); previewImageMeta.addProperty("size", imageBytes.length); previewImageMeta.addProperty("diskName", imageId);
            previewImageMeta.addProperty("channel", "general"); previewImageMeta.addProperty("time", System.currentTimeMillis()); store.addMessage(previewImageMeta);
            String imageUrl = url.substring(0, url.lastIndexOf('/') + 1) + imageId;
            var imagePreview = client.send(java.net.http.HttpRequest.newBuilder(java.net.URI.create(imageUrl + "?preview=1")).GET().build(), java.net.http.HttpResponse.BodyHandlers.ofByteArray());
            assertEquals(200, imagePreview.statusCode()); assertEquals("image/png", imagePreview.headers().firstValue("Content-Type").orElse(""));
            assertTrue(imagePreview.headers().firstValue("Content-Disposition").orElse("").startsWith("inline;")); assertArrayEquals(imageBytes, imagePreview.body());
            var imageDownload = client.send(java.net.http.HttpRequest.newBuilder(java.net.URI.create(imageUrl)).GET().build(), java.net.http.HttpResponse.BodyHandlers.ofByteArray());
            assertEquals(200, imageDownload.statusCode()); assertEquals("application/octet-stream", imageDownload.headers().firstValue("Content-Type").orElse(""));
            assertTrue(imageDownload.headers().firstValue("Content-Disposition").orElse("").startsWith("attachment;")); assertArrayEquals(imageBytes, imageDownload.body());

            String audioId = UUID.randomUUID().toString(); Path audioPath = root.resolve("files").resolve(audioId); byte[] audioBytes = "abcdefghij".getBytes(StandardCharsets.UTF_8);
            java.nio.file.Files.write(audioPath, audioBytes); JsonObject audio = new JsonObject(); audio.addProperty("id", audioId); audio.addProperty("type", "file");
            audio.addProperty("name", "voice.webm"); audio.addProperty("mime", "audio/webm;codecs=opus"); audio.addProperty("size", audioBytes.length); audio.addProperty("diskName", audioId);
            audio.addProperty("channel", "general"); audio.addProperty("time", System.currentTimeMillis()); store.addMessage(audio);
            var audioRange = client.send(java.net.http.HttpRequest.newBuilder(java.net.URI.create(url.substring(0, url.lastIndexOf('/') + 1) + audioId + "?preview=1"))
                    .header("Range", "bytes=2-4").GET().build(), java.net.http.HttpResponse.BodyHandlers.ofByteArray());
            assertEquals(206, audioRange.statusCode()); assertArrayEquals("cde".getBytes(StandardCharsets.UTF_8), audioRange.body());

            String htmlId = UUID.randomUUID().toString(); Path htmlPath = root.resolve("files").resolve(htmlId); java.nio.file.Files.writeString(htmlPath, "<script>alert(1)</script>");
            JsonObject html = new JsonObject(); html.addProperty("id", htmlId); html.addProperty("type", "file"); html.addProperty("name", "active.html");
            html.addProperty("mime", "text/html"); html.addProperty("size", 27); html.addProperty("diskName", htmlId); html.addProperty("channel", "general");
            html.addProperty("time", System.currentTimeMillis()); store.addMessage(html);
            var blockedPreview = client.send(java.net.http.HttpRequest.newBuilder(java.net.URI.create(url.substring(0, url.lastIndexOf('/') + 1) + htmlId + "?preview=1"))
                    .GET().build(), java.net.http.HttpResponse.BodyHandlers.ofByteArray());
            assertEquals(415, blockedPreview.statusCode());

            String largeImageId = UUID.randomUUID().toString(); Path largeImage = root.resolve("files").resolve(largeImageId);
            java.nio.file.Files.write(largeImage, new byte[8 * 1024 * 1024 + 1]); JsonObject image = new JsonObject();
            image.addProperty("id", largeImageId); image.addProperty("type", "file"); image.addProperty("name", "large.png");
            image.addProperty("mime", "image/png"); image.addProperty("size", 8 * 1024 * 1024 + 1); image.addProperty("diskName", largeImageId);
            image.addProperty("channel", "general"); image.addProperty("time", System.currentTimeMillis()); store.addMessage(image);
            var preview = client.send(java.net.http.HttpRequest.newBuilder(java.net.URI.create(url.substring(0, url.lastIndexOf('/') + 1) + largeImageId + "?preview=1")).GET().build(), java.net.http.HttpResponse.BodyHandlers.ofByteArray());
            assertEquals(413, preview.statusCode());
        }
    }

    @Test void fileServerServesOfficePreviewAndEnforcesItsSizeLimit() throws Exception {
        Path root=temp.resolve("office-preview-room");
        try(RoomStore store=new RoomStore(root);FileServer server=new FileServer(store,0)){
            Path docx=temp.resolve("preview.docx");
            try(var document=new org.apache.poi.xwpf.usermodel.XWPFDocument();var output=java.nio.file.Files.newOutputStream(docx)){
                document.createParagraph().createRun().setText("مستند معاينة Office");document.write(output);
            }
            byte[] bytes=java.nio.file.Files.readAllBytes(docx);String owner="client_office_sender_00001",transfer=UUID.randomUUID().toString();
            JsonObject metadata=new JsonObject();metadata.addProperty("transferId",transfer);metadata.addProperty("name","preview.docx");metadata.addProperty("mime","application/vnd.openxmlformats-officedocument.wordprocessingml.document");metadata.addProperty("size",bytes.length);metadata.addProperty("channel","general");
            store.beginUpload(metadata,"office-test",owner);store.appendChunk(transfer,0,Base64.getEncoder().encodeToString(bytes),owner);JsonObject saved=store.completeUpload(transfer,owner);server.start();
            String url="http://127.0.0.1:"+server.port()+"/api/files/"+saved.get("id").getAsString()+"?preview=1";
            var response=java.net.http.HttpClient.newHttpClient().send(java.net.http.HttpRequest.newBuilder(java.net.URI.create(url)).GET().build(),java.net.http.HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            assertEquals(200,response.statusCode());assertTrue(response.headers().firstValue("Content-Type").orElse("").startsWith("text/html"));assertTrue(response.body().contains("مستند معاينة Office"));assertTrue(response.headers().firstValue("Content-Security-Policy").orElse("").contains("default-src 'none'"));
        }
    }
}
