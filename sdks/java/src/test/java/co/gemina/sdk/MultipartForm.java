package co.gemina.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import okhttp3.MediaType;

/**
 * Splits a captured {@code multipart/form-data} request into its parts, using
 * the boundary from the request's own {@code Content-Type} header.
 */
final class MultipartForm {

    /** One part: its form name, optional filename, media type and raw bytes. */
    static final class Part {
        final String name;
        final String filename;
        final MediaType contentType;
        final byte[] body;

        Part(String name, String filename, MediaType contentType, byte[] body) {
            this.name = name;
            this.filename = filename;
            this.contentType = contentType;
            this.body = body;
        }

        String text() {
            return new String(body, StandardCharsets.UTF_8);
        }

        /**
         * The filename as UTF-8. The headers are decoded as ISO-8859-1 (one
         * char per byte), so a raw UTF-8 name is re-read from those bytes.
         */
        String utf8Filename() {
            return filename == null ? null
                    : new String(filename.getBytes(StandardCharsets.ISO_8859_1), StandardCharsets.UTF_8);
        }

        /** {@code type/subtype} without parameters such as the charset. */
        String mediaType() {
            return contentType == null ? null : contentType.type() + "/" + contentType.subtype();
        }
    }

    // A parameter value is a quoted string or a bare token (RFC 7578 / RFC 2045).
    private static final Pattern NAME = Pattern.compile("(?:^|;)\\s*name=(?:\"([^\"]*)\"|([^;\\s\"]+))");
    private static final Pattern FILENAME = Pattern.compile(";\\s*filename=(?:\"([^\"]*)\"|([^;\\s\"]+))");

    private final String boundary;
    private final List<Part> parts;

    private MultipartForm(String boundary, List<Part> parts) {
        this.boundary = boundary;
        this.parts = parts;
    }

    static MultipartForm parse(CaptureServer.Request request) {
        String header = request.header("Content-Type");
        assertNotNull(header, "multipart request has no Content-Type header");
        MediaType contentType = MediaType.get(header);
        assertEquals("multipart/form-data", contentType.type() + "/" + contentType.subtype());
        String boundary = contentType.parameter("boundary");
        assertNotNull(boundary, "multipart Content-Type has no boundary: " + header);

        // ISO-8859-1 maps every byte to one char, so binary file parts survive
        // the round trip back to bytes.
        String raw = new String(request.body, StandardCharsets.ISO_8859_1);
        String[] sections = raw.split(Pattern.quote("--" + boundary), -1);
        List<Part> parts = new ArrayList<Part>();
        // sections[0] is the empty preamble; the last one is the closing "--\r\n".
        for (int i = 1; i < sections.length - 1; i++) {
            String section = sections[i];
            String withoutFraming = section.substring("\r\n".length(), section.length() - "\r\n".length());
            int split = withoutFraming.indexOf("\r\n\r\n");
            String headerBlock = withoutFraming.substring(0, split);
            byte[] body = withoutFraming.substring(split + "\r\n\r\n".length())
                    .getBytes(StandardCharsets.ISO_8859_1);

            String disposition = null;
            MediaType partType = null;
            for (String line : headerBlock.split("\r\n")) {
                int colon = line.indexOf(':');
                String name = line.substring(0, colon).trim().toLowerCase(Locale.ROOT);
                String value = line.substring(colon + 1).trim();
                if (name.equals("content-disposition")) {
                    disposition = value;
                } else if (name.equals("content-type")) {
                    partType = MediaType.get(value);
                }
            }
            assertNotNull(disposition, "part without Content-Disposition:\n" + section);
            parts.add(new Part(formName(disposition), group(FILENAME, disposition), partType, body));
        }
        return new MultipartForm(boundary, parts);
    }

    /** The boundary from the request's {@code Content-Type} header. */
    String boundary() {
        return boundary;
    }

    List<Part> parts() {
        return Collections.unmodifiableList(parts);
    }

    /** Every part with this form name, in the order they were sent. */
    List<Part> named(String name) {
        List<Part> matching = new ArrayList<Part>();
        for (Part part : parts) {
            if (name.equals(part.name)) {
                matching.add(part);
            }
        }
        return matching;
    }

    /** The one part with this form name; fails if there are zero or several. */
    Part single(String name) {
        List<Part> matching = named(name);
        assertEquals(1, matching.size(), "expected exactly one '" + name + "' part");
        return matching.get(0);
    }

    /** The {@code name} of a {@code Content-Disposition: form-data; name="..."} header value. */
    static String formName(String disposition) {
        return group(NAME, disposition);
    }

    private static String group(Pattern pattern, String value) {
        Matcher matcher = pattern.matcher(value);
        if (!matcher.find()) {
            return null;
        }
        return matcher.group(1) != null ? matcher.group(1) : matcher.group(2);
    }
}
