import { describe, it, expect } from 'vitest';
import { ChatQueryInDTOAnswerFormatEnum, GeminaClient } from '../src';
import { fetchAnswering, type SentRequest } from './scripted-fetch';

/**
 * What spec 1.19.0 changed for callers, sent and read through a GeminaClient
 * whose fetch is a local fake: `answerFormat` on the chat query, on its answer
 * and on each transcript message. The ids and the text are made up.
 */

const SESSION_ID = '5b0c7d1e-3f2a-4c69-9d18-7a6e4b2c1f03';
const QUERY_URL = 'https://api.example.test/api/v1/chat/query';

/** A ChatQueryOutDTO body with every property, answered in markdown. */
const MARKDOWN_ANSWER = {
  createdAt: null,
  createdAtTimestamp: null,
  servedAt: '2026-12-18T07:40:12.305118',
  servedAtTimestamp: 1797579612.305118,
  answer: '| Vendor | Total |\n| --- | --- |\n| Northwind Paper | 1,240.00 |',
  answerFormat: 'markdown',
  confident: true,
  citations: ['7f3a2b10-5c4d-4e6f-8a9b-0c1d2e3f4a5b'],
  intent: 'aggregation',
  sessionId: SESSION_ID,
};

/** One transcript message with every property but `answerFormat`. */
function message(role: string, content: string, turnIndex: number): Record<string, unknown> {
  const assistant = role === 'assistant';
  return {
    createdAt: '2026-12-18T07:40:12.301907',
    createdAtTimestamp: 1797579612.301907,
    role,
    content,
    turnIndex,
    confident: assistant ? true : null,
    citations: assistant ? [] : null,
    intent: assistant ? 'aggregation' : null,
  };
}

/** A ChatTranscriptOutDTO body: a user message, a markdown answer, a plain
 *  answer, and an answer stored before API 1.19.0, which has no key. */
const TRANSCRIPT = {
  createdAt: null,
  createdAtTimestamp: null,
  servedAt: '2026-12-18T07:41:03.118204',
  servedAtTimestamp: 1797579663.118204,
  session: {
    createdAt: '2026-12-18T07:39:58.120044',
    createdAtTimestamp: 1797579598.120044,
    id: SESSION_ID,
    title: 'Spend by vendor',
    endUserId: null,
    turnCount: 3,
    lastActivityAt: '2026-12-18T07:40:12.301907',
    resumable: true,
    purgeAt: '2027-03-18T07:39:58.120044',
    purgedAt: null,
    purgeReason: null,
  },
  count: 4,
  messages: [
    { ...message('user', 'Total by vendor?', 0), answerFormat: null },
    { ...message('assistant', '**Northwind Paper**: 1,240.00', 0), answerFormat: 'markdown' },
    { ...message('assistant', 'Item A*B_2 costs 12.50', 1), answerFormat: 'plain' },
    message('assistant', 'Two invoices.', 2),
  ],
};

/** JSON.stringify gives undefined, and no error, for a value JSON cannot
 *  hold (undefined, a function): refused here, where the fixture is encoded. */
function toJson(body: unknown): string {
  const json: string | undefined = JSON.stringify(body);
  if (json === undefined) {
    throw new TypeError(`a scripted reply cannot be encoded as JSON: ${String(body)}`);
  }
  return json;
}

/** An API-key client whose fetch records each request and answers 200 with
 *  the next body, encoded as JSON. */
function clientAnswering(bodies: unknown[], sent: SentRequest[]): GeminaClient {
  return new GeminaClient('test-api-key', 'https://api.example.test', {
    fetchApi: fetchAnswering(bodies.map(toJson), sent),
  });
}

describe('spec 1.19.0 on the wire: the chat answer format', () => {
  it('a query that asks for markdown sends answerFormat, and the answer says which format it is in', async () => {
    const sent: SentRequest[] = [];
    const client = clientAnswering([MARKDOWN_ANSWER], sent);

    const reply = await client.chat.chatQuery({
      chatQueryInDTO: { message: 'Total by vendor?', answerFormat: 'markdown' },
    });

    expect(sent).toHaveLength(1);
    expect([sent[0].method, sent[0].url.href, sent[0].headers.get('X-API-Key')]).toEqual([
      'POST',
      QUERY_URL,
      'test-api-key',
    ]);
    expect(sent[0].body).toContain('"answerFormat":"markdown"');
    expect(JSON.parse(sent[0].body as string)).toStrictEqual({ message: 'Total by vendor?', answerFormat: 'markdown' });
    // The generated constants are the same strings.
    expect(ChatQueryInDTOAnswerFormatEnum).toEqual({ Plain: 'plain', Markdown: 'markdown' });
    expect(reply.answerFormat).toBe('markdown');
    expect(reply.answer).toBe(MARKDOWN_ANSWER.answer);
    expect(reply.sessionId).toBe(SESSION_ID);
  });

  it('a query built without answerFormat does not send the key', async () => {
    const sent: SentRequest[] = [];
    const client = clientAnswering([{ ...MARKDOWN_ANSWER, answerFormat: 'plain' }], sent);

    const reply = await client.chat.chatQuery({ chatQueryInDTO: { message: 'Total by vendor?' } });

    // The generated serializer writes the key with an undefined value and
    // JSON.stringify drops it: the API applies its own default, plain.
    expect(sent[0].body).toBe('{"message":"Total by vendor?"}');
    expect(reply.answerFormat).toBe('plain');
  });

  it('the answer format is read as the string sent: a value added later, and no key at all', async () => {
    const { answerFormat: _dropped, ...older } = MARKDOWN_ANSWER; // an API older than 1.19.0
    const sent: SentRequest[] = [];
    const client = clientAnswering([{ ...MARKDOWN_ANSWER, answerFormat: 'html' }, older], sent);

    const later = await client.chat.chatQuery({ chatQueryInDTO: { message: 'Total by vendor?' } });
    const withoutKey = await client.chat.chatQuery({ chatQueryInDTO: { message: 'Total by vendor?' } });

    expect(sent).toHaveLength(2);
    // A plain string on purpose: not an enum, so nothing is mapped or refused.
    expect(later.answerFormat).toBe('html');
    expect(later.answer).toBe(MARKDOWN_ANSWER.answer);
    // The generated reader does not fill in the spec's default.
    expect(withoutKey.answerFormat).toBeUndefined();
    expect(withoutKey.answer).toBe(MARKDOWN_ANSWER.answer);
  });

  it('a transcript reads each message format: markdown, plain, null and a missing key', async () => {
    const sent: SentRequest[] = [];
    const client = clientAnswering([TRANSCRIPT], sent);

    const transcript = await client.chat.getChatSession({ sessionId: SESSION_ID });

    expect([sent[0].method, sent[0].url.href]).toEqual([
      'GET',
      `https://api.example.test/api/v1/chat/sessions/${SESSION_ID}`,
    ]);
    expect(transcript.messages.map((msg) => [msg.role, msg.turnIndex, msg.answerFormat])).toEqual([
      // The generated reader turns a null and a missing key alike into undefined.
      ['user', 0, undefined],
      ['assistant', 0, 'markdown'],
      ['assistant', 1, 'plain'],
      ['assistant', 2, undefined],
    ]);
    expect(transcript.messages[2].content).toBe('Item A*B_2 costs 12.50');
    expect(transcript.count).toBe(4);
  });

  it('the conversation helper does not set answerFormat, so its turns do not send the key', async () => {
    const sent: SentRequest[] = [];
    const plain = { ...MARKDOWN_ANSWER, answer: 'Northwind Paper: 1,240.00', answerFormat: 'plain' };
    const client = clientAnswering([plain, plain], sent);
    const chat = client.conversation({ endUserId: 'eu-1' });

    const first = await chat.send('Total by vendor?');
    await chat.send('And the largest invoice?');

    expect(sent.map((request) => [request.method, request.url.href])).toEqual([
      ['POST', QUERY_URL],
      ['POST', QUERY_URL],
    ]);
    expect(JSON.parse(sent[0].body as string)).toStrictEqual({ message: 'Total by vendor?', endUserId: 'eu-1' });
    expect(JSON.parse(sent[1].body as string)).toStrictEqual({
      message: 'And the largest invoice?',
      endUserId: 'eu-1',
      sessionId: SESSION_ID,
    });
    expect(first.answerFormat).toBe('plain');
    expect(chat.sessionId).toBe(SESSION_ID);
  });
});
