package com.wasel;

import static org.junit.jupiter.api.Assertions.*;

import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class OfficePreviewServiceLimitsTest {
    @TempDir Path temp;

    @Test void rejectsOversizedOfficeDocumentBeforeParsing() throws Exception {
        Path file = temp.resolve("oversized.docx");
        try (RandomAccessFile sparse = new RandomAccessFile(file.toFile(), "rw")) {
            sparse.setLength(OfficePreviewService.MAX_INPUT_BYTES + 1);
        }
        IOException error = assertThrows(IOException.class, () -> OfficePreviewService.render(file, "oversized.docx"));
        assertTrue(error.getMessage().contains("32 ميغابايت"));
    }
}
