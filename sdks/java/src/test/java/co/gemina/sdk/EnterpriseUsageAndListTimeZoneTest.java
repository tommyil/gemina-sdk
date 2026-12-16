package co.gemina.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.net.URLDecoder;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.Test;

import co.gemina.sdk.generated.api.EnterpriseApi;
import co.gemina.sdk.generated.model.EnterpriseTransactionListOutDTO;
import co.gemina.sdk.generated.model.EnterpriseTransactionOutDTO;
import co.gemina.sdk.generated.model.ExtractionsViewOutDTO;
import co.gemina.sdk.generated.model.OperationType;
import co.gemina.sdk.generated.model.UsageSummaryOutDTO;

/**
 * What spec 1.18.0 changed for callers, read and sent through a session-token
 * {@link GeminaClient} against a loopback server: the usage summary's
 * {@code dataRefreshedAt} (a UTC time the API sends with no offset), a
 * transaction's exact {@code amountCentsDecimal}, and the {@code timezone}
 * query parameter on the extractions list.
 *
 * <p>{@link GeminaClient} has no accessor for the Enterprise group, so the
 * tests build it on the client's own {@code ApiClient}, as the facade builds
 * its groups.</p>
 */
class EnterpriseUsageAndListTimeZoneTest {

    /** A staging {@code GET /api/v1/enterprise/me/usage} body, as sent but for the contract id. */
    private static final String USAGE = "{\"createdAt\":null,\"createdAtTimestamp\":null,"
            + "\"contractId\":\"0f6d2a41-3b7e-4c58-9a10-5d2e8c7b4f13\",\"periodStart\":\"2026-12-01T00:00:00\","
            + "\"periodEnd\":\"2027-01-01T00:00:00\",\"totalUsageCents\":10,\"lineItems\":[{\"createdAt\":null,"
            + "\"createdAtTimestamp\":null,\"operationType\":\"header\",\"modelType\":\"velox\",\"featureType\":\"basic\","
            + "\"units\":6,\"totalCostCents\":9,\"totalBeforeDiscountCents\":9,\"totalDiscountCents\":0},"
            + "{\"createdAt\":null,\"createdAtTimestamp\":null,\"operationType\":\"index\",\"modelType\":\"invictus\","
            + "\"featureType\":\"basic\",\"units\":1,\"totalCostCents\":1,\"totalBeforeDiscountCents\":1,"
            + "\"totalDiscountCents\":0}],\"dataRefreshedAt\":\"2026-12-15T21:19:52.214325\"}";

    private static final String REFRESHED_AT_PAIR = "\"dataRefreshedAt\":\"2026-12-15T21:19:52.214325\"";

    /** {@code EnterpriseTransactionListOutDTO} with every property of both models present. */
    private static final String TRANSACTIONS = "{\"servedAt\":\"2026-12-15T21:20:03.118204\","
            + "\"servedAtTimestamp\":1797369603.118204,\"createdAt\":null,\"createdAtTimestamp\":null,\"count\":2,"
            + "\"transactions\":[{\"createdAt\":\"2026-12-15T09:14:07.552310\",\"createdAtTimestamp\":1797326047.55231,"
            + "\"id\":\"6f0b2c1a-7d3e-4a5b-8c9d-0e1f2a3b4c5d\",\"amountCents\":2,\"amountCentsDecimal\":\"1.35\","
            + "\"description\":\"Invoice headers (velox)\",\"discountCents\":0,\"discountPercent\":\"10.00\","
            + "\"referenceId\":\"28677df7-033a-409f-8b70-1568ddd17ea0\",\"referenceExternalId\":\"po-1042\","
            + "\"referenceFilename\":\"invoice-1042.pdf\"},"
            + "{\"createdAt\":\"2026-12-14T16:02:41.090417\",\"createdAtTimestamp\":1797264161.090417,"
            + "\"id\":\"9a8b7c6d-5e4f-4321-a0b1-c2d3e4f5a6b7\",\"amountCents\":5,\"amountCentsDecimal\":null,"
            + "\"description\":null,\"discountCents\":null,\"discountPercent\":null,\"referenceId\":null,"
            + "\"referenceExternalId\":null,\"referenceFilename\":null}]}";

    /** {@code ExtractionsViewOutDTO} for a list with nothing in it. */
    private static final String NO_EXTRACTIONS = "{\"servedAt\":\"2026-12-15T21:21:10.402716\","
            + "\"servedAtTimestamp\":1797369670.402716,\"createdAt\":null,\"createdAtTimestamp\":null,"
            + "\"status\":\"success\",\"meta\":{\"count\":0,\"skip\":0,\"limit\":100,\"sortField\":\"created_at\","
            + "\"sortMethod\":\"desc\",\"filters\":{}},\"data\":{\"extractions\":[]},\"errors\":[]}";

    @Test
    void theUsageSummaryReadsTheRefreshTimeAsUtcAndNullWhenAbsent() throws Exception {
        String withNull = USAGE.replace(REFRESHED_AT_PAIR, "\"dataRefreshedAt\":null");
        String withoutKey = USAGE.replace("," + REFRESHED_AT_PAIR, "");
        assertTrue(withNull.contains("\"dataRefreshedAt\":null"));
        assertFalse(withoutKey.contains("dataRefreshedAt"));

        Iterator<String> bodies = Arrays.asList(USAGE, withNull, withoutKey).iterator();
        try (CaptureServer server = CaptureServer.start(request -> new CaptureServer.Response(200, bodies.next()))) {
            EnterpriseApi enterprise = enterpriseOf(GeminaClient.withSessionToken("account-login-jwt", server.url()));

            UsageSummaryOutDTO usage = enterprise.getMyUsage(null, null, null);

            // The facade's lenient format reads a time with no offset as UTC. The
            // offset is fixed, not taken from the JVM's default zone, so the
            // value is the same on every machine. OffsetDateTime.equals compares
            // the local time and the offset, not only the instant.
            assertEquals(OffsetDateTime.of(2026, 12, 15, 21, 19, 52, 214_325_000, ZoneOffset.UTC),
                    usage.getDataRefreshedAt());
            assertEquals("2026-12-15T21:19:52.214325Z", usage.getDataRefreshedAt().toString());
            assertEquals(Integer.valueOf(10), usage.getTotalUsageCents());
            assertEquals(2, usage.getLineItems().size());
            assertEquals(OperationType.HEADER, usage.getLineItems().get(0).getOperationType());
            assertEquals(OperationType.INDEX, usage.getLineItems().get(1).getOperationType());

            UsageSummaryOutDTO nullTime = enterprise.getMyUsage(null, null, null);
            assertNull(nullTime.getDataRefreshedAt());
            assertEquals(Integer.valueOf(10), nullTime.getTotalUsageCents());

            // An API from before 1.18.0 does not send the key.
            UsageSummaryOutDTO noKey = enterprise.getMyUsage(null, null, null);
            assertNull(noKey.getDataRefreshedAt());
            assertEquals(Integer.valueOf(10), noKey.getTotalUsageCents());
            assertEquals(2, noKey.getLineItems().size());

            assertEquals(3, server.requests().size());
            for (CaptureServer.Request request : server.requests()) {
                assertEquals("GET", request.method);
                assertEquals("/api/v1/enterprise/me/usage", request.path);
                assertNull(request.query);
            }
        }
    }

    @Test
    void aTransactionKeepsItsExactAmountAsTheStringSent() throws Exception {
        try (CaptureServer server = CaptureServer.start(request -> new CaptureServer.Response(200, TRANSACTIONS))) {
            EnterpriseApi enterprise = enterpriseOf(GeminaClient.withSessionToken("account-login-jwt", server.url()));

            EnterpriseTransactionListOutDTO list = enterprise.getMyTransactions(null, null);

            assertEquals(1, server.requests().size());
            assertEquals("GET", server.requests().get(0).method);
            assertEquals("/api/v1/enterprise/me/transactions", server.requests().get(0).path);
            assertEquals(Integer.valueOf(2), list.getCount());
            assertEquals(2, list.getTransactions().size());

            EnterpriseTransactionOutDTO exact = list.getTransactions().get(0);
            assertEquals("1.35", exact.getAmountCentsDecimal());
            assertEquals(Integer.valueOf(2), exact.getAmountCents());

            EnterpriseTransactionOutDTO roundedOnly = list.getTransactions().get(1);
            assertNull(roundedOnly.getAmountCentsDecimal());
            assertEquals(Integer.valueOf(5), roundedOnly.getAmountCents());
        }
    }

    @Test
    void theExtractionsListSendsTheTimeZoneUnderItsOwnName() throws Exception {
        try (CaptureServer server = CaptureServer.start(request -> new CaptureServer.Response(200, NO_EXTRACTIONS))) {
            GeminaClient client = GeminaClient.withSessionToken("account-login-jwt", server.url());

            // skip, limit, fromDate, toDate, timezone, sortField, then sortMethod and the five filters after them.
            ExtractionsViewOutDTO view = client.documents().findDocumentExtractionsByUser(null, null,
                    LocalDate.of(2026, 12, 1), LocalDate.of(2026, 12, 15), "Asia/Jerusalem", "created_at",
                    null, null, null, null, null, null);

            assertEquals(1, server.requests().size());
            CaptureServer.Request request = server.requests().get(0);
            assertEquals("GET", request.method);
            assertEquals("/api/v1/documents/extractions/user", request.path);
            Map<String, List<String>> query = parseQuery(request.query);
            assertEquals(Collections.singletonList("Asia/Jerusalem"), query.get("timezone"));
            assertEquals(Collections.singletonList("created_at"), query.get("sort_field"));
            assertEquals(Collections.singletonList("2026-12-01"), query.get("from_date"));
            assertEquals(Collections.singletonList("2026-12-15"), query.get("to_date"));
            assertEquals(4, query.size(), "only the four values passed are sent: " + request.query);
            assertTrue(view.getData().getExtractions().isEmpty());
        }
    }

    /** The Enterprise group on the client's own ApiClient, the way GeminaClient builds webhooks(). */
    private static EnterpriseApi enterpriseOf(GeminaClient client) {
        return new EnterpriseApi(client.getApiClient());
    }

    /** The raw query's values by name, percent-decoded, in the order sent. */
    private static Map<String, List<String>> parseQuery(String rawQuery) throws Exception {
        Map<String, List<String>> query = new LinkedHashMap<String, List<String>>();
        if (rawQuery == null || rawQuery.isEmpty()) {
            return query;
        }
        for (String pair : rawQuery.split("&")) {
            int equals = pair.indexOf('=');
            String name = URLDecoder.decode(equals < 0 ? pair : pair.substring(0, equals), "UTF-8");
            String value = equals < 0 ? "" : URLDecoder.decode(pair.substring(equals + 1), "UTF-8");
            List<String> values = query.get(name);
            if (values == null) {
                values = new ArrayList<String>();
                query.put(name, values);
            }
            values.add(value);
        }
        return query;
    }
}
