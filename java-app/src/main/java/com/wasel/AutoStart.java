package com.wasel;

import java.io.IOException;
import java.io.ByteArrayOutputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.TimeUnit;

public final class AutoStart {
    private static final String RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
    private AutoStart() { }

    public static void sync(boolean enabled) throws IOException, InterruptedException {
        if (!System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("win")) return;
        if (enabled) {
            String launcher = System.getProperty("jpackage.app-path", "");
            if (launcher.isBlank()) launcher = ProcessHandle.current().info().command().orElse("");
            if (launcher.isBlank() || !Files.isRegularFile(Path.of(launcher)) || !launcher.toLowerCase(Locale.ROOT).endsWith(".exe"))
                throw new IOException("خيار بدء Windows متاح بعد تثبيت نسخة واصل؛ شغّل التطبيق من ملف EXE المثبّت.");
            run("reg.exe", "add", RUN_KEY, "/v", "WaselLAN", "/t", "REG_SZ", "/d", "\"" + launcher + "\"", "/f");
        } else {
            try { run("reg.exe", "delete", RUN_KEY, "/v", "WaselLAN", "/f"); }
            catch (IOException ignored) { }
        }
    }

    private static void run(String... command) throws IOException, InterruptedException {
        Process process = new ProcessBuilder(command).redirectErrorStream(true).start();
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        Thread reader = new Thread(() -> {
            try (var input = process.getInputStream()) {
                byte[] buffer = new byte[1024]; int count, retained = 0;
                while ((count = input.read(buffer)) != -1) {
                    int keep = Math.min(count, Math.max(0, 16 * 1024 - retained));
                    if (keep > 0) { output.write(buffer, 0, keep); retained += keep; }
                }
            } catch (IOException ignored) { }
        }, "wasel-reg-output");
        reader.setDaemon(true); reader.start();
        try {
            if (!process.waitFor(8, TimeUnit.SECONDS)) {
                process.destroyForcibly(); process.waitFor(2, TimeUnit.SECONDS);
                throw new IOException("انتهت مهلة تحديث إعداد بدء Windows.");
            }
            reader.join(1000);
            if (process.exitValue() != 0) throw new IOException("تعذر تحديث إعداد بدء Windows: " + output.toString(StandardCharsets.UTF_8).strip());
        } catch (InterruptedException ex) {
            process.destroyForcibly(); Thread.currentThread().interrupt(); throw ex;
        } finally {
            if (process.isAlive()) process.destroyForcibly();
        }
    }
}
