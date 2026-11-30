package co.gemina.sdk;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import co.gemina.sdk.generated.ApiException;

/**
 * Wire-level proof that the documented facade path — {@code new
 * GeminaClient(apiKey, baseUrl)} then {@code client.fileTag().tagDocument()}
 * or {@code client.templates().generateTemplate()} — routes through
 * {@link GeminaApiClient}: file parts carry the caller's filename, Hebrew
 * included, and their image type (HEIC/HEIF/AVIF too). The unit tests on
 * {@code buildRequestBodyMultipart} alone can't prove the facade wires the
 * custom client.
 *
 * <p>{@code regression_} tests failed before their fix (the generated part
 * writer threw on a non-ASCII filename); {@code guard_} tests pass before and
 * after.</p>
 */
class GeminaFileTagContentTypeWireTest {

    /** Minimal ISO-BMFF prefix: size + 'ftyp' + major brand 'heic'. */
    private static final byte[] HEIC_BYTES = {
            0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'h', 'e', 'i', 'c'
    };

    @TempDir
    Path tempDir;

    private File image(String name) throws IOException {
        File file = tempDir.resolve(name).toFile();
        Files.write(file.toPath(), HEIC_BYTES);
        return file;
    }

    /** Every request is answered 415: only the captured request matters. */
    private static CaptureServer unsupportedMediaType() throws IOException {
        return CaptureServer.start(request -> new CaptureServer.Response(415, "{\"detail\":\"unsupported\"}"));
    }

    /** The request's only part is the file, with this name (read as UTF-8) and media type. */
    private static void assertSingleFilePart(CaptureServer.Request request, File file, String mediaType) {
        MultipartForm form = MultipartForm.parse(request);
        assertEquals(1, form.parts().size(), "the upload sends only the file");
        MultipartForm.Part part = form.single("file");
        assertEquals(file.getName(), part.utf8Filename());
        assertEquals(mediaType, part.mediaType(), "media type of " + file.getName());
        assertArrayEquals(HEIC_BYTES, part.body);
    }

    @Test
    void guard_facadeFileTagSendsTheImageTypeForHeicHeifAndAvif() throws Exception {
        String[][] cases = {
                {"photo.heic", "image/heic"},
                {"photo.heif", "image/heif"},
                {"photo.avif", "image/avif"},
        };
        try (CaptureServer server = unsupportedMediaType()) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());
            for (String[] c : cases) {
                File file = image(c[0]);
                assertThrows(ApiException.class, () -> client.fileTag().tagDocument(file));
            }

            List<CaptureServer.Request> requests = server.requests();
            assertEquals(cases.length, requests.size());
            for (int i = 0; i < cases.length; i++) {
                CaptureServer.Request request = requests.get(i);
                assertEquals("POST /api/v1/filetag", request.method + " " + request.path);
                assertNull(request.query, "no external_id was passed");
                assertSingleFilePart(request, tempDir.resolve(cases[i][0]).toFile(), cases[i][1]);
            }
        }
    }

    @Test
    void guard_facadeFileTagSendsTheExternalIdInTheQueryString() throws Exception {
        try (CaptureServer server = unsupportedMediaType()) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());
            File heic = image("photo.heic");

            assertThrows(ApiException.class, () -> client.fileTag().tagDocument(heic, "tutorial & scope"));

            CaptureServer.Request request = server.requests().get(0);
            assertEquals("external_id=tutorial%20%26%20scope", request.query);
            assertSingleFilePart(request, heic, "image/heic");
        }
    }

    @Test
    void guard_facadeTemplateUploadSendsImageHeic() throws Exception {
        try (CaptureServer server = unsupportedMediaType()) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());
            File heic = image("photo.heic");

            assertThrows(ApiException.class, () -> client.templates().generateTemplate(heic));

            List<CaptureServer.Request> requests = server.requests();
            assertEquals(1, requests.size());
            assertSingleFilePart(requests.get(0), heic, "image/heic");
        }
    }

    @Test
    void regression_facadeFileTagAndTemplateUploadSendAHebrewFilename() throws Exception {
        try (CaptureServer server = unsupportedMediaType()) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());
            File hebrew = image("חשבונית.png");

            assertThrows(ApiException.class, () -> client.fileTag().tagDocument(hebrew));
            assertThrows(ApiException.class, () -> client.templates().generateTemplate(hebrew));

            List<CaptureServer.Request> requests = server.requests();
            assertEquals(2, requests.size());
            for (CaptureServer.Request request : requests) {
                assertSingleFilePart(request, hebrew, "image/png");
            }
        }
    }

    @Test
    void guard_facadeFileTagSendsAnAsciiFilenameByteForByte() throws Exception {
        try (CaptureServer server = unsupportedMediaType()) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());
            // The filename promise's punctuation, all ASCII.
            File ascii = image("Invoice (copy) 2026-11_a, b's & c+d #3 [x];.png");

            assertThrows(ApiException.class, () -> client.fileTag().tagDocument(ascii));

            MultipartForm form = MultipartForm.parse(server.requests().get(0));
            assertEquals(1, form.parts().size(), "the upload sends only the file");
            // Headers are decoded one char per byte, so this is a byte comparison.
            assertEquals(ascii.getName(), form.single("file").filename);
        }
    }
}
