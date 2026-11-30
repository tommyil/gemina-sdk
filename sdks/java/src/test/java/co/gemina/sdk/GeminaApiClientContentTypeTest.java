package co.gemina.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertNotNull;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import okhttp3.MediaType;
import okhttp3.MultipartBody;
import okhttp3.RequestBody;

/**
 * Offline tests for the file part's {@code Content-Type}: the name's final
 * extension is looked up first in the API's own format list, and only other
 * extensions go to the JDK's {@code content-types.properties}. That table
 * predates HEIC/HEIF/AVIF (octet-stream, which the content-type-driven
 * FileTag endpoint rejects with a 415) and reads a {@code #} in the name as a
 * URL fragment.
 *
 * <p>{@code regression_} tests failed before their fix; the rest are guards
 * that pass before and after.</p>
 */
class GeminaApiClientContentTypeTest {

    @TempDir
    Path tempDir;

    /** Minimal ISO-BMFF prefix: size + 'ftyp' + major brand 'heic'. */
    private static final byte[] HEIC_BYTES = {
            0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'h', 'e', 'i', 'c'
    };

    private static final byte[] PNG_BYTES = {
            (byte) 0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'
    };

    private MediaType buildAndGetFilePartContentType(String fileName, byte[] content)
            throws IOException {
        File file = tempDir.resolve(fileName).toFile();
        Files.write(file.toPath(), content);

        Map<String, Object> formParams = new LinkedHashMap<String, Object>();
        formParams.put("file", file);

        RequestBody body = new GeminaApiClient().buildRequestBodyMultipart(formParams);
        MultipartBody multipart = (MultipartBody) body;
        assertEquals(1, multipart.size());
        return multipart.part(0).body().contentType();
    }

    @Test
    void uppercaseExtensionIsMappedToo() throws IOException {
        MediaType contentType = buildAndGetFilePartContentType("PHOTO.HEIC", HEIC_BYTES);
        assertEquals(MediaType.parse("image/heic"), contentType);
    }

    /**
     * Guard: every extension the API accepts gets the API's type, in any case.
     * Each name puts a {@code .txt} before a {@code #}: the JDK reads the rest
     * as a URL fragment and answers text/plain, so a mapping missing from the
     * SDK's table fails here instead of passing on the JDK's own answer.
     */
    @ParameterizedTest(name = "{0}")
    @CsvSource({
            "scan.txt #2.pdf, application/pdf",
            "scan.txt #2.png, image/png",
            "scan.txt #2.jpg, image/jpeg",
            "scan.txt #2.JPEG, image/jpeg",
            "scan.txt #2.gif, image/gif",
            "scan.txt #2.webp, image/webp",
            "scan.txt #2.heic, image/heic",
            "scan.txt #2.hif, image/heic",
            "scan.txt #2.heif, image/heif",
            "scan.txt #2.avif, image/avif",
    })
    void guard_everyApiFormatGetsTheApiType(String fileName, String expected) throws IOException {
        assertEquals(MediaType.parse(expected), buildAndGetFilePartContentType(fileName, PNG_BYTES));
    }

    /**
     * Regression: the JDK reads {@code #} as the start of a URL fragment, so
     * the generated lookup typed this PDF by the {@code .png} before it.
     */
    @Test
    void regression_aHashInTheNameKeepsTheFinalExtensionsType() throws IOException {
        MediaType contentType = buildAndGetFilePartContentType("חשבונית.png #2.pdf", PNG_BYTES);
        assertEquals(MediaType.parse("application/pdf"), contentType);
    }

    @Test
    void guard_anExtensionOutsideTheApiListKeepsTheJdkType() throws IOException {
        MediaType contentType = buildAndGetFilePartContentType("notes.txt", PNG_BYTES);
        assertEquals(MediaType.parse("text/plain"), contentType);
    }

    @Test
    void guard_aNameWithoutAnExtensionIsOctetStream() throws IOException {
        // "pdf" alone is a name, not an extension.
        MediaType contentType = buildAndGetFilePartContentType("pdf", PNG_BYTES);
        assertEquals(MediaType.parse("application/octet-stream"), contentType);
    }

    /** A client that chooses every file part's type itself, and records the file it was asked about. */
    private static final class FixedTypeGeminaApiClient extends GeminaApiClient {
        File askedAbout;

        @Override
        public String guessContentTypeFromFile(File file) {
            askedAbout = file;
            return "application/x-chosen-by-subclass";
        }
    }

    @Test
    void guard_aSubclassOverridingTheTypeStillDecidesIt() throws IOException {
        File file = tempDir.resolve("scan.pdf").toFile();
        Files.write(file.toPath(), PNG_BYTES);

        FixedTypeGeminaApiClient client = new FixedTypeGeminaApiClient();
        MultipartBody multipart = (MultipartBody) client
                .buildRequestBodyMultipart(Collections.<String, Object>singletonMap("file", file));

        assertEquals(MediaType.parse("application/x-chosen-by-subclass"), multipart.part(0).body().contentType());
        // The subclass gets the caller's File itself, so it can open it.
        assertSame(file, client.askedAbout);
    }

    @Test
    void unknownExtensionStaysOctetStream() throws IOException {
        MediaType contentType = buildAndGetFilePartContentType("data.zzz", PNG_BYTES);
        assertEquals(MediaType.parse("application/octet-stream"), contentType);
    }
}
