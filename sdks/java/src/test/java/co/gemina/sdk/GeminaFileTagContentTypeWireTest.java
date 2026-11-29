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
 * {@link GeminaApiClient} and labels HEIC/HEIF/AVIF file parts with their
 * image type. The unit test on {@code buildRequestBodyMultipart} alone can't
 * prove the facade wires the custom client.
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

    /** The request's only part is the file, with this name and media type. */
    private static void assertSingleFilePart(CaptureServer.Request request, File file, String mediaType) {
        MultipartForm form = MultipartForm.parse(request);
        assertEquals(1, form.parts().size(), "the upload sends only the file");
        MultipartForm.Part part = form.single("file");
        assertEquals(file.getName(), part.filename);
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
}
