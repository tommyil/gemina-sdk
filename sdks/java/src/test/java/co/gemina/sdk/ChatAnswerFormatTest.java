package co.gemina.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Iterator;
import java.util.List;
import java.util.UUID;

import org.junit.jupiter.api.Test;

import com.google.gson.JsonParser;

import co.gemina.sdk.GeminaClient.GeminaChatConversation;
import co.gemina.sdk.generated.model.ChatMessageOutDTO;
import co.gemina.sdk.generated.model.ChatQueryInDTO;
import co.gemina.sdk.generated.model.ChatQueryOutDTO;
import co.gemina.sdk.generated.model.ChatTranscriptOutDTO;

/**
 * What spec 1.19.0 changed for callers, sent and read through a
 * {@link GeminaClient} against a loopback server: {@code answerFormat} on the
 * chat query, on its answer and on each transcript message. The ids and the
 * text are made up.
 */
class ChatAnswerFormatTest {

    private static final String SESSION_ID = "5b0c7d1e-3f2a-4c69-9d18-7a6e4b2c1f03";

    private static final String MARKDOWN_TABLE = "| Vendor | Total |\n| --- | --- |\n| Northwind Paper | 1,240.00 |";

    /** A {@code ChatQueryOutDTO} body with every property, answered in markdown. */
    private static final String MARKDOWN_ANSWER = "{\"createdAt\":null,\"createdAtTimestamp\":null,"
            + "\"servedAt\":\"2026-12-18T07:40:12.305118\",\"servedAtTimestamp\":1797579612.305118,"
            + "\"answer\":\"| Vendor | Total |\\n| --- | --- |\\n| Northwind Paper | 1,240.00 |\","
            + "\"answerFormat\":\"markdown\",\"confident\":true,"
            + "\"citations\":[\"7f3a2b10-5c4d-4e6f-8a9b-0c1d2e3f4a5b\"],\"intent\":\"aggregation\","
            + "\"sessionId\":\"" + SESSION_ID + "\"}";

    private static final String FORMAT_PAIR = "\"answerFormat\":\"markdown\"";

    private static final String PLAIN_ANSWER = MARKDOWN_ANSWER.replace(FORMAT_PAIR, "\"answerFormat\":\"plain\"");

    /**
     * A {@code ChatTranscriptOutDTO} body: a user message, a markdown answer, a
     * plain answer, and an answer stored before API 1.19.0, which has no key.
     */
    private static final String TRANSCRIPT = "{\"createdAt\":null,\"createdAtTimestamp\":null,"
            + "\"servedAt\":\"2026-12-18T07:41:03.118204\",\"servedAtTimestamp\":1797579663.118204,"
            + "\"session\":{\"createdAt\":\"2026-12-18T07:39:58.120044\",\"createdAtTimestamp\":1797579598.120044,"
            + "\"id\":\"" + SESSION_ID + "\",\"title\":\"Spend by vendor\",\"endUserId\":null,\"turnCount\":3,"
            + "\"lastActivityAt\":\"2026-12-18T07:40:12.301907\",\"resumable\":true,"
            + "\"purgeAt\":\"2027-03-18T07:39:58.120044\",\"purgedAt\":null,\"purgeReason\":null},\"count\":4,"
            + "\"messages\":["
            + "{\"createdAt\":\"2026-12-18T07:40:12.301907\",\"createdAtTimestamp\":1797579612.301907,"
            + "\"role\":\"user\",\"content\":\"Total by vendor?\",\"turnIndex\":0,\"confident\":null,"
            + "\"citations\":null,\"intent\":null,\"answerFormat\":null},"
            + "{\"createdAt\":\"2026-12-18T07:40:12.301907\",\"createdAtTimestamp\":1797579612.301907,"
            + "\"role\":\"assistant\",\"content\":\"**Northwind Paper**: 1,240.00\",\"turnIndex\":0,\"confident\":true,"
            + "\"citations\":[],\"intent\":\"aggregation\",\"answerFormat\":\"markdown\"},"
            + "{\"createdAt\":\"2026-12-18T07:40:12.301907\",\"createdAtTimestamp\":1797579612.301907,"
            + "\"role\":\"assistant\",\"content\":\"Item A*B_2 costs 12.50\",\"turnIndex\":1,\"confident\":true,"
            + "\"citations\":[],\"intent\":\"aggregation\",\"answerFormat\":\"plain\"},"
            + "{\"createdAt\":\"2026-12-18T07:40:12.301907\",\"createdAtTimestamp\":1797579612.301907,"
            + "\"role\":\"assistant\",\"content\":\"Two invoices.\",\"turnIndex\":2,\"confident\":true,"
            + "\"citations\":[],\"intent\":\"aggregation\"}]}";

    @Test
    void aQueryThatAsksForMarkdownSendsAnswerFormatAndTheAnswerSaysItsFormat() throws Exception {
        try (CaptureServer server = answering(MARKDOWN_ANSWER)) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());

            ChatQueryOutDTO reply = client.chat().chatQuery(new ChatQueryInDTO()
                    .message("Total by vendor?")
                    .answerFormat(ChatQueryInDTO.AnswerFormatEnum.MARKDOWN));

            assertEquals(1, server.requests().size());
            CaptureServer.Request request = server.requests().get(0);
            assertEquals("POST", request.method);
            assertEquals("/api/v1/chat/query", request.path);
            assertEquals("test-api-key", request.header("X-API-Key"));
            assertTrue(request.bodyText().contains("\"answerFormat\":\"markdown\""), request.bodyText());
            assertBody("{\"answerFormat\":\"markdown\",\"message\":\"Total by vendor?\"}", request);

            assertEquals("markdown", reply.getAnswerFormat());
            assertEquals(MARKDOWN_TABLE, reply.getAnswer());
            assertEquals(UUID.fromString(SESSION_ID), reply.getSessionId());
        }
    }

    @Test
    void aQueryBuiltWithoutAnswerFormatSendsPlain() throws Exception {
        try (CaptureServer server = answering(PLAIN_ANSWER)) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());

            ChatQueryOutDTO reply = client.chat().chatQuery(new ChatQueryInDTO().message("Total by vendor?"));

            // The field starts as PLAIN and is written like a value the caller
            // set: every chat query carries the key, so the API must know it
            // (1.19.0 or later).
            assertBody("{\"answerFormat\":\"plain\",\"message\":\"Total by vendor?\"}", server.requests().get(0));
            assertEquals("plain", reply.getAnswerFormat());
        }
    }

    @Test
    void theAnswerFormatIsReadAsTheStringSentAndAsPlainWithoutTheKey() throws Exception {
        String later = MARKDOWN_ANSWER.replace(FORMAT_PAIR, "\"answerFormat\":\"html\"");
        String older = MARKDOWN_ANSWER.replace(FORMAT_PAIR + ",", ""); // an API older than 1.19.0
        assertTrue(later.contains("\"answerFormat\":\"html\""));
        assertFalse(older.contains("answerFormat"));

        try (CaptureServer server = answering(later, older)) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());

            ChatQueryOutDTO fromLater = client.chat().chatQuery(new ChatQueryInDTO().message("Total by vendor?"));
            ChatQueryOutDTO withoutKey = client.chat().chatQuery(new ChatQueryInDTO().message("Total by vendor?"));

            assertEquals(2, server.requests().size());
            // A plain string on purpose: not an enum, so a value added later is kept.
            assertEquals("html", fromLater.getAnswerFormat());
            assertNull(fromLater.getAdditionalProperties());
            assertEquals(MARKDOWN_TABLE, fromLater.getAnswer());
            // The field's initial value, the spec's default, stays when the key is absent.
            assertEquals("plain", withoutKey.getAnswerFormat());
            assertEquals(MARKDOWN_TABLE, withoutKey.getAnswer());
        }
    }

    @Test
    void aTranscriptReadsEachMessageFormatMarkdownPlainNullAndAMissingKey() throws Exception {
        try (CaptureServer server = answering(TRANSCRIPT)) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());

            ChatTranscriptOutDTO transcript = client.chat().getChatSession(UUID.fromString(SESSION_ID), null, null, null);

            CaptureServer.Request request = server.requests().get(0);
            assertEquals("GET", request.method);
            assertEquals("/api/v1/chat/sessions/" + SESSION_ID, request.path);
            List<String> read = new ArrayList<String>();
            for (ChatMessageOutDTO msg : transcript.getMessages()) {
                read.add(msg.getRole() + "/" + msg.getTurnIndex() + "/" + msg.getAnswerFormat());
            }
            assertEquals(Arrays.asList("user/0/null", "assistant/0/markdown", "assistant/1/plain", "assistant/2/null"),
                    read);
            assertNull(transcript.getMessages().get(0).getAnswerFormat());
            assertNull(transcript.getMessages().get(3).getAnswerFormat());
            assertNull(transcript.getMessages().get(1).getAdditionalProperties());
            assertEquals("Item A*B_2 costs 12.50", transcript.getMessages().get(2).getContent());
            assertEquals(Integer.valueOf(4), transcript.getCount());
        }
    }

    @Test
    void theConversationHelperDoesNotSetAnswerFormatSoItsTurnsSendPlain() throws Exception {
        try (CaptureServer server = answering(PLAIN_ANSWER, PLAIN_ANSWER)) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());
            GeminaChatConversation chat = client.conversation("eu-1");

            ChatQueryOutDTO first = chat.send("Total by vendor?");
            chat.send("And the largest invoice?");

            List<CaptureServer.Request> requests = server.requests();
            assertEquals(2, requests.size());
            for (CaptureServer.Request request : requests) {
                assertEquals("POST", request.method);
                assertEquals("/api/v1/chat/query", request.path);
            }
            assertBody("{\"answerFormat\":\"plain\",\"endUserId\":\"eu-1\",\"message\":\"Total by vendor?\"}",
                    requests.get(0));
            assertBody("{\"answerFormat\":\"plain\",\"endUserId\":\"eu-1\",\"message\":\"And the largest invoice?\","
                    + "\"sessionId\":\"" + SESSION_ID + "\"}", requests.get(1));
            assertEquals("plain", first.getAnswerFormat());
            assertEquals(UUID.fromString(SESSION_ID), chat.getSessionId());
        }
    }

    /** A server that answers 200 with each body in turn. */
    private static CaptureServer answering(String... bodies) throws Exception {
        Iterator<String> queue = Arrays.asList(bodies).iterator();
        return CaptureServer.start(request -> new CaptureServer.Response(200, queue.next()));
    }

    /** Compares the whole JSON object sent, key for key, whatever the order. */
    private static void assertBody(String expected, CaptureServer.Request request) {
        assertEquals(JsonParser.parseString(expected), JsonParser.parseString(request.bodyText()));
    }
}
