package com.wasel;

import static org.junit.jupiter.api.Assertions.*;

import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.zip.CRC32;
import javax.imageio.ImageIO;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class PrinterServiceSafetyTest {
    @TempDir Path temp;

    @Test void rejectsDeclaredPixelCountBeforeDecoding() throws Exception {
        Path image = temp.resolve("oversized.png");
        Files.write(image, pngHeader(7000, 7000));
        IOException error = assertThrows(IOException.class, () -> PrinterService.readPrintImage(image));
        assertTrue(error.getMessage().contains("24 مليون بكسل"));
    }

    @Test void acceptsSmallValidImage() throws Exception {
        Path image = temp.resolve("small.png");
        assertTrue(ImageIO.write(new BufferedImage(12, 8, BufferedImage.TYPE_INT_ARGB), "png", image.toFile()));
        BufferedImage decoded = PrinterService.readPrintImage(image);
        assertEquals(12, decoded.getWidth());
        assertEquals(8, decoded.getHeight());
    }

    private static byte[] pngHeader(int width, int height) throws IOException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try (DataOutputStream out = new DataOutputStream(bytes)) {
            out.write(new byte[]{(byte) 137, 80, 78, 71, 13, 10, 26, 10});
            out.writeInt(13);
            byte[] type = new byte[]{'I', 'H', 'D', 'R'};
            byte[] data = new byte[]{
                    (byte) (width >>> 24), (byte) (width >>> 16), (byte) (width >>> 8), (byte) width,
                    (byte) (height >>> 24), (byte) (height >>> 16), (byte) (height >>> 8), (byte) height,
                    8, 6, 0, 0, 0};
            out.write(type); out.write(data);
            CRC32 crc = new CRC32(); crc.update(type); crc.update(data); out.writeInt((int) crc.getValue());
        }
        return bytes.toByteArray();
    }
}
