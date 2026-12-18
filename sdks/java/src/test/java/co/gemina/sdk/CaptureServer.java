package co.gemina.sdk;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.UUID;

import com.sun.net.httpserver.HttpServer;

/**
 * A local HTTP server that records every request it receives and answers
 * from a {@link Responder}. Built on the JDK's {@link HttpServer}, so the
 * tests see the bytes that would go on the network without adding a
 * dependency.
 */
final class CaptureServer implements AutoCloseable {

    /** One recorded request. Header names are case-insensitive. */
    static final class Request {
        final String method;
        final String path;
        /** The raw (still percent-encoded) query string, or null if there is none. */
        final String query;
        final Map<String, List<String>> headers;
        final byte[] body;

        Request(String method, String path, String query, Map<String, List<String>> headers, byte[] body) {
            this.method = method;
            this.path = path;
            this.query = query;
            this.headers = headers;
            this.body = body;
        }

        /** The header's values, in the order they were sent; empty if absent. */
        List<String> headers(String name) {
            List<String> values = headers.get(name);
            return values == null ? Collections.<String>emptyList() : values;
        }

        String header(String name) {
            List<String> values = headers(name);
            return values.isEmpty() ? null : values.get(0);
        }

        String bodyText() {
            return new String(body, StandardCharsets.UTF_8);
        }
    }

    /** The status and JSON body to answer one request with. */
    static final class Response {
        final int status;
        final String json;

        Response(int status, String json) {
            this.status = status;
            this.json = json;
        }
    }

    @FunctionalInterface
    interface Responder {
        Response respond(Request request);
    }

    private final HttpServer server;
    private final List<Request> requests = Collections.synchronizedList(new ArrayList<Request>());

    private CaptureServer(Responder responder) throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            Map<String, List<String>> headers = new TreeMap<String, List<String>>(String.CASE_INSENSITIVE_ORDER);
            headers.putAll(exchange.getRequestHeaders());
            Request request = new Request(exchange.getRequestMethod(), exchange.getRequestURI().getPath(),
                    exchange.getRequestURI().getRawQuery(), headers, readAll(exchange.getRequestBody()));
            requests.add(request);
            Response response = responder.respond(request);
            byte[] body = response.json.getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(response.status, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.start();
    }

    static CaptureServer start(Responder responder) throws IOException {
        return new CaptureServer(responder);
    }

    /**
     * Answers 200 with each of {@code bodies} in turn. A request beyond them
     * is recorded too, and refused with a 500 whose body names it.
     */
    static CaptureServer answering(String... bodies) throws IOException {
        Iterator<String> queue = Arrays.asList(bodies).iterator();
        return start(request -> queue.hasNext()
                ? new Response(200, queue.next())
                : new Response(500, "{\"detail\":\"unexpected request " + request.method + " " + request.path
                        + ": all " + bodies.length + " scripted replies were already used\"}"));
    }

    /**
     * Answers like the API's processing flow: a file or URL submit is accepted
     * as {@code pending} under {@code correlationId}, and the result poll for it
     * returns {@code resultJson}. Anything else is a 404.
     */
    static CaptureServer processing(UUID correlationId, String resultJson) throws IOException {
        String pending = "{\"status\":\"pending\",\"data\":null,\"meta\":{\"correlationId\":\"" + correlationId + "\"}}";
        return start(request -> {
            if ("POST".equals(request.method) && request.path.startsWith("/api/v1/documents/")) {
                return new Response(202, pending);
            }
            if ("GET".equals(request.method)
                    && request.path.equals("/api/v1/documents/results/" + correlationId)) {
                return new Response(200, resultJson);
            }
            return new Response(404, "{\"detail\":\"Not Found\"}");
        });
    }

    /** A terminal {@code success} result with no extractions. */
    static String successResult(UUID correlationId) {
        return "{\"status\":\"success\",\"meta\":{\"correlationId\":\"" + correlationId + "\"},"
                + "\"data\":{\"extractions\":[]}}";
    }

    String url() {
        return "http://127.0.0.1:" + server.getAddress().getPort();
    }

    /** A snapshot of the requests received so far, in arrival order. */
    List<Request> requests() {
        synchronized (requests) {
            return new ArrayList<Request>(requests);
        }
    }

    @Override
    public void close() {
        server.stop(0);
    }

    /** Java 8-compatible InputStream drain (no InputStream.readAllBytes). */
    private static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int read;
        while ((read = in.read(buffer)) != -1) {
            out.write(buffer, 0, read);
        }
        return out.toByteArray();
    }
}
