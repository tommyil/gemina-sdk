/**
 * <GeminaChat> — offline component tests with a mocked @gemina/sdk.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Profiler } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GeminaChat, GeminaChatAnswer } from '../src/chat';
import { GeminaTokenManager } from '../src/token-manager';

const { chatQuery, deleteChatSession, withSessionToken } = vi.hoisted(() => {
  const chatQuery = vi.fn();
  const deleteChatSession = vi.fn();
  const withSessionToken = vi.fn((_token: string, _baseUrl?: string) => ({
    chat: { chatQuery, deleteChatSession },
  }));
  return { chatQuery, deleteChatSession, withSessionToken };
});

vi.mock('@gemina/sdk', () => ({
  GeminaClient: { withSessionToken },
}));

/**
 * A ResponseError-shaped rejection whose `.response` behaves like the raw fetch
 * Response the SDK throws: a `status`, a `Retry-After` header, and a JSON body
 * carrying the standard `{ errors: [{ error_code, description }] }` envelope.
 */
function httpError(
  status: number,
  opts: { errorCode?: string; description?: string; retryAfter?: number; body?: unknown } = {},
): Error {
  const error = new Error(`Response returned an error code (${status})`);
  const body =
    opts.body !== undefined
      ? opts.body
      : opts.errorCode !== undefined || opts.description !== undefined
      ? {
          status: 'failed',
          errors: [{ error_code: opts.errorCode, description: opts.description }],
        }
      : undefined;
  const response = {
    status,
    headers: {
      get(name: string): string | null {
        if (opts.retryAfter !== undefined && name.toLowerCase() === 'retry-after') {
          return String(opts.retryAfter);
        }
        return null;
      },
    },
    clone() {
      return this;
    },
    async json(): Promise<unknown> {
      if (body === undefined) {
        throw new Error('no body'); // mirrors an empty / non-JSON error body
      }
      return body;
    },
  };
  (error as unknown as { response: unknown }).response = response;
  return error;
}

function answer(text: string, overrides: Record<string, unknown> = {}) {
  // The API always returns a sessionId; default one so responses are realistic.
  return { answer: text, citations: [], confident: true, sessionId: 'sess-1', ...overrides };
}

function makeManager() {
  let n = 0;
  const fetchToken = vi.fn(async () => ({
    token: `eyJhbGciOiJIUzI1NiJ9.payload${++n}.signature`,
    expiresIn: 900,
  }));
  return { tokenManager: new GeminaTokenManager({ fetchToken }), fetchToken };
}

function renderChat(extraProps: Partial<Parameters<typeof GeminaChat>[0]> = {}) {
  const { tokenManager, fetchToken } = makeManager();
  const utils = render(<GeminaChat tokenManager={tokenManager} {...extraProps} />);
  return { ...utils, tokenManager, fetchToken };
}

async function sendMessage(text: string) {
  fireEvent.change(screen.getByLabelText('Chat message'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
}

afterEach(() => {
  cleanup();
  chatQuery.mockReset();
  deleteChatSession.mockReset();
  withSessionToken.mockClear();
});

describe('GeminaChat — rendering', () => {
  it('renders a labelled input, send button, and an accessible message log', () => {
    renderChat({ placeholder: 'Ask me' });

    expect(screen.getByLabelText('Chat message')).toBeTruthy();
    expect(screen.getByPlaceholderText('Ask me')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send message' })).toBeTruthy();
    const log = screen.getByRole('log');
    expect(log.getAttribute('aria-busy')).toBe('false');
  });

  it('renders the header title before any conversation starts', () => {
    renderChat({ title: "Gemina's AI Rep" });

    expect(screen.getByText("Gemina's AI Rep")).toBeTruthy();
    // No conversation yet — the title stands alone, without "New chat".
    expect(screen.queryByRole('button', { name: 'New chat' })).toBeNull();
  });

  it('opens with no assistant message unless a greeting is given', () => {
    renderChat();
    expect(screen.getByRole('log').querySelector('.gemina-chat__msg--assistant')).toBeNull();
  });

  it('shows no header at all without a title or messages', () => {
    renderChat();
    expect(document.querySelector('.gemina-chat__header')).toBeNull();
  });

  it('keeps the title next to "New chat" once a conversation starts', async () => {
    chatQuery.mockResolvedValueOnce(answer('Sure.'));
    renderChat({ title: 'Acme Invoices' });

    await sendMessage('hi');
    await screen.findByText('Sure.');
    expect(screen.getByText('Acme Invoices')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New chat' })).toBeTruthy();
  });

  it('shows the intro in an empty conversation and clears it on the first message', async () => {
    chatQuery.mockResolvedValueOnce(answer('42.'));
    renderChat({ intro: 'Answers come from your indexed document data.' });

    expect(screen.getByText('Answers come from your indexed document data.')).toBeTruthy();
    await sendMessage('total?');
    await screen.findByText('42.');
    expect(screen.queryByText('Answers come from your indexed document data.')).toBeNull();
  });

  it('renders newline-separated intro text as distinct paragraphs', () => {
    renderChat({ intro: 'Answers come from indexed data.\nOriginal files are not visible.' });

    const intro = document.querySelector('.gemina-chat__intro');
    const lines = intro?.querySelectorAll('.gemina-chat__intro-line');
    expect(lines?.length).toBe(2);
    expect(lines?.[0]?.textContent).toBe('Answers come from indexed data.');
    expect(lines?.[1]?.textContent).toBe('Original files are not visible.');
  });

  it('"New chat" brings the intro back', async () => {
    chatQuery.mockResolvedValueOnce(answer('42.'));
    renderChat({ intro: 'Indexed data only.' });

    await sendMessage('total?');
    await screen.findByText('42.');
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
    expect(screen.getByText('Indexed data only.')).toBeTruthy();
  });

  it('opens with the greeting as an assistant bubble, one paragraph per line', async () => {
    renderChat({ greeting: 'Hi! Ask me about your invoices.\n\nI only see what Gemina extracted.' });

    await screen.findByText('Hi! Ask me about your invoices.');
    const bubble = document.querySelector('.gemina-chat__msg--greeting');
    expect(bubble?.classList.contains('gemina-chat__msg--assistant')).toBe(true);
    const lines = bubble?.querySelectorAll('.gemina-chat__greeting-line');
    expect(Array.from(lines ?? []).map((line) => line.textContent)).toEqual([
      'Hi! Ask me about your invoices.',
      'I only see what Gemina extracted.',
    ]);
    // Text only: markup in the prop is shown as written.
    expect(bubble?.querySelector('b, a, img')).toBeNull();
  });

  it('lets each greeting paragraph find its own direction, or holds the one given', async () => {
    const { unmount } = renderChat({ greeting: 'Hi! Ask me anything.\nכמה הוצאתי החודש?' });
    await screen.findByText('Hi! Ask me anything.');
    const auto = Array.from(document.querySelectorAll('.gemina-chat__greeting-line'));
    expect(auto.map((line) => line.getAttribute('dir'))).toEqual(['auto', 'auto']);
    unmount();

    // A direction given to the widget is the root's, and every paragraph inherits it.
    renderChat({ greeting: 'Hi!\nשלום', dir: 'rtl' });
    await screen.findByText('שלום');
    const fixed = Array.from(document.querySelectorAll('.gemina-chat__greeting-line'));
    expect(fixed.map((line) => line.getAttribute('dir'))).toEqual([null, null]);
    expect(fixed[0]?.closest('[dir]')?.getAttribute('dir')).toBe('rtl');
  });

  it('keeps the greeting above the conversation, never sends it, and shows it again after "New chat"', async () => {
    chatQuery.mockResolvedValue(answer('42.'));
    deleteChatSession.mockResolvedValue(undefined);
    renderChat({ greeting: 'Hello there.' });

    await sendMessage('total?');
    await screen.findByText('42.');
    const log = screen.getByRole('log');
    const bubbles = Array.from(log.querySelectorAll('.gemina-chat__msg')).map((b) => b.textContent);
    expect(bubbles).toEqual(['Hello there.', 'total?', '42.']);
    expect(chatQuery).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(chatQuery.mock.calls[0])).not.toContain('Hello there.');

    fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
    expect(await screen.findByText('Hello there.')).toBeTruthy();
    expect(screen.queryByText('42.')).toBeNull();
  });

  it('draws no greeting bubble, and no typing, for a blank greeting', () => {
    renderChat({ greeting: ' \n ' });
    expect(document.querySelector('.gemina-chat__msg--greeting')).toBeNull();
    expect(document.querySelector('.gemina-chat__typing--greeting')).toBeNull();
  });

  it('keeps a long placeholder on one line, cut with an ellipsis', () => {
    renderChat();
    const css = document.head.querySelector('style[data-gemina-chat]')?.textContent ?? '';
    const rule = css.slice(css.indexOf('.gemina-chat__input::placeholder'));
    expect(rule).toMatch(/^\.gemina-chat__input::placeholder \{[^}]*white-space: nowrap;[^}]*text-overflow: ellipsis;/);
  });

  it('injects its stylesheet once, with a stable data attribute', () => {
    renderChat();
    renderChat();
    const styles = document.head.querySelectorAll('style[data-gemina-chat]');
    expect(styles.length).toBe(1);
    expect(styles[0]?.textContent).toContain('.gemina-chat');
  });
});

describe('GeminaChat — sending a message', () => {
  it('shows the user turn, the answer, and clickable citation chips', async () => {
    chatQuery.mockResolvedValueOnce(
      answer('You spent 4,200 ILS at Acme.', { citations: ['doc-1', 'doc-2'] }),
    );
    const onCitationClick = vi.fn();
    const { fetchToken } = renderChat({
      baseUrl: 'https://api.example.test',
      endUserId: 'end-user-7',
      onCitationClick,
    });

    await sendMessage('How much did I spend at Acme?');

    expect(await screen.findByText('You spent 4,200 ILS at Acme.')).toBeTruthy();
    expect(screen.getByText('How much did I spend at Acme?')).toBeTruthy();

    // Token from the manager (a JWT, never an API key), base URL forwarded.
    expect(fetchToken).toHaveBeenCalledTimes(1);
    expect(withSessionToken).toHaveBeenCalledTimes(1);
    const [token, baseUrl] = withSessionToken.mock.calls[0] ?? [];
    expect(token?.split('.')).toHaveLength(3);
    expect(baseUrl).toBe('https://api.example.test');
    expect(chatQuery).toHaveBeenCalledWith({
      chatQueryInDTO: {
        message: 'How much did I spend at Acme?',
        endUserId: 'end-user-7',
        answerFormat: 'markdown',
      },
    });

    // Citation chips render and surface documentId on click.
    fireEvent.click(screen.getByRole('button', { name: /doc-1/ }));
    expect(onCitationClick).toHaveBeenCalledWith('doc-1');
    expect(screen.getByRole('button', { name: /doc-2/ })).toBeTruthy();
  });

  it('submits on Enter and inserts a newline (no submit) on Shift+Enter', async () => {
    chatQuery.mockResolvedValueOnce(answer('ok'));
    renderChat();
    const input = screen.getByLabelText('Chat message');

    fireEvent.change(input, { target: { value: 'first line' } });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(chatQuery).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByText('ok')).toBeTruthy();
    expect(chatQuery).toHaveBeenCalledTimes(1);
  });

  it('a held Enter sends once: its repeats send nothing', async () => {
    chatQuery.mockResolvedValue(answer('ok'));
    renderChat();
    const input = screen.getByLabelText('Chat message');

    fireEvent.change(input, { target: { value: 'my draft' } });
    fireEvent.keyDown(input, { key: 'Enter', repeat: true });
    expect(chatQuery).not.toHaveBeenCalled();
    expect((input as HTMLTextAreaElement).value).toBe('my draft');

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByText('ok')).toBeTruthy();
    expect(chatQuery).toHaveBeenCalledTimes(1);
  });

  it('marks a confident=false answer with the low-confidence treatment', async () => {
    chatQuery.mockResolvedValueOnce(
      answer('Maybe around 12 invoices.', { confident: false }),
    );
    const { container } = renderChat();

    await sendMessage('How many invoices?');

    await screen.findByText('Maybe around 12 invoices.');
    const bubble = container.querySelector('.gemina-chat__msg--low-confidence');
    expect(bubble).toBeTruthy();
    expect(screen.getByText(/low confidence/i)).toBeTruthy();
  });

  it('accepts citations given as objects with documentId (defensive shape)', async () => {
    chatQuery.mockResolvedValueOnce(
      answer('Cited.', { citations: [{ documentId: 'doc-obj-1' }] }),
    );
    const onCitationClick = vi.fn();
    renderChat({ onCitationClick });

    await sendMessage('cite me');
    await screen.findByText('Cited.');

    fireEvent.click(screen.getByRole('button', { name: /doc-obj-1/ }));
    expect(onCitationClick).toHaveBeenCalledWith('doc-obj-1');
  });
});

describe('GeminaChat — answer format', () => {
  it('asks for markdown and draws an answer the server says is markdown', async () => {
    chatQuery.mockResolvedValueOnce(
      answer('Total: **4,200 ILS**\n\n| Vendor | Total |\n|--|--:|\n| Acme | 4,200 |', {
        answerFormat: 'markdown',
      }),
    );
    renderChat();

    await sendMessage('How much did I spend at Acme?');

    const bold = await screen.findByText('4,200 ILS');
    expect(bold.tagName).toBe('STRONG');
    const bubble = bold.closest('.gemina-chat__msg--assistant');
    expect(bubble?.classList.contains('gemina-chat__msg--markdown')).toBe(true);
    expect(bubble?.querySelectorAll('td')).toHaveLength(2);
    expect(chatQuery.mock.calls[0]?.[0].chatQueryInDTO.answerFormat).toBe('markdown');
  });

  it.each([
    ['plain', { answerFormat: 'plain' }],
    ['nothing (an API before 1.19.0)', {}],
    ['a format this version does not know', { answerFormat: 'html' }],
  ])('shows the answer as it is when the server says %s', async (_label, fields) => {
    // A plain answer holds document data as it is: * and _ in it are not formatting.
    chatQuery.mockResolvedValueOnce(answer('SKU **A_1** costs 5 * 3 <b>ILS</b>', fields));
    renderChat();

    await sendMessage('What does the SKU cost?');

    const bubble = await screen.findByText('SKU **A_1** costs 5 * 3 <b>ILS</b>');
    expect(bubble.classList.contains('gemina-chat__msg--markdown')).toBe(false);
    expect(bubble.querySelector('strong, b, em')).toBeNull();
  });

  it('answerFormat="plain" sends the request this component always sent', async () => {
    chatQuery.mockResolvedValueOnce(answer('Plain **as before**.', { answerFormat: 'plain' }));
    renderChat({ answerFormat: 'plain', endUserId: 'end-user-7' });

    await sendMessage('Anything?');

    expect(await screen.findByText('Plain **as before**.')).toBeTruthy();
    expect(chatQuery).toHaveBeenCalledWith({
      chatQueryInDTO: { message: 'Anything?', endUserId: 'end-user-7' },
    });
  });

  it('an API that does not know answerFormat: asks again without it, once, and stops sending it', async () => {
    // What an API before 1.19.0 answers: the field is refused before anything runs.
    const refused = httpError(422, {
      body: {
        detail: [
          { loc: ['body', 'answerFormat'], msg: 'Extra inputs are not permitted', type: 'extra_forbidden' },
        ],
      },
    });
    chatQuery
      .mockRejectedValueOnce(refused)
      .mockResolvedValueOnce(answer('Plain **as before**.'))
      .mockResolvedValueOnce(answer('Second answer.'));
    renderChat({ endUserId: 'eu-1' });

    await sendMessage('first');
    expect(await screen.findByText('Plain **as before**.')).toBeTruthy();
    await sendMessage('second');
    expect(await screen.findByText('Second answer.')).toBeTruthy();

    expect(chatQuery.mock.calls.map((call) => call[0].chatQueryInDTO)).toEqual([
      { message: 'first', endUserId: 'eu-1', answerFormat: 'markdown' },
      { message: 'first', endUserId: 'eu-1' },
      { message: 'second', endUserId: 'eu-1', sessionId: 'sess-1' },
    ]);
  });

  it.each([
    ['a question the API could not answer', { errorCode: 'UNPROCESSABLE_ERROR' }],
    ['another field refused', { body: { detail: [{ loc: ['body', 'message'], type: 'string_too_long' }] } }],
    ['a body that is not the validation shape', { body: { detail: 'nope' } }],
  ])('does not ask again on a 422 for %s', async (_label, opts) => {
    chatQuery.mockRejectedValueOnce(httpError(422, opts));
    renderChat();

    await sendMessage('What?');

    expect(await screen.findByText("We couldn't answer that. Try rephrasing your question.")).toBeTruthy();
    expect(chatQuery).toHaveBeenCalledTimes(1);
  });

  it('hands onAnswer the server answer unchanged, markdown text included', async () => {
    const served = answer('**Bold**', { answerFormat: 'markdown' });
    chatQuery.mockResolvedValueOnce(served);
    const onAnswer = vi.fn();
    renderChat({ onAnswer });

    await sendMessage('Hi');

    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith(served));
  });

  it('keeps the low-confidence note and the citations under a markdown answer', async () => {
    chatQuery.mockResolvedValueOnce(
      answer('- **one**\n- two', { answerFormat: 'markdown', confident: false, citations: ['doc-9'] }),
    );
    renderChat();

    await sendMessage('List them');

    const item = await screen.findByText('one');
    const bubble = item.closest('.gemina-chat__msg--assistant');
    expect(bubble?.querySelector('.gemina-chat__low-confidence-note')).not.toBeNull();
    expect(screen.getByRole('button', { name: /doc-9/ })).toBeTruthy();
  });
});

describe('GeminaChat — conversation sessions', () => {
  it('omits sessionId on the first turn and threads it back on the next', async () => {
    chatQuery
      .mockResolvedValueOnce(answer('first', { sessionId: 'sess-abc' }))
      .mockResolvedValueOnce(answer('second', { sessionId: 'sess-abc' }));
    renderChat({ endUserId: 'eu-1' });

    await sendMessage('turn one');
    await screen.findByText('first');
    // First turn starts fresh: no sessionId sent.
    expect(chatQuery).toHaveBeenNthCalledWith(1, {
      chatQueryInDTO: { message: 'turn one', endUserId: 'eu-1', answerFormat: 'markdown' },
    });

    await sendMessage('turn two');
    await screen.findByText('second');
    // Follow-up carries the id returned by turn one — memory.
    expect(chatQuery).toHaveBeenNthCalledWith(2, {
      chatQueryInDTO: { message: 'turn two', endUserId: 'eu-1', sessionId: 'sess-abc', answerFormat: 'markdown' },
    });
  });

  it('on a 404 for a turn that carried a session: drops it and retries fresh (transparent)', async () => {
    chatQuery
      .mockResolvedValueOnce(answer('first', { sessionId: 'sess-old' })) // establishes a session
      .mockRejectedValueOnce(httpError(404, { errorCode: 'CHAT_SESSION_NOT_FOUND' })) // expired
      .mockResolvedValueOnce(answer('recovered', { sessionId: 'sess-new' })); // fresh retry
    renderChat();

    await sendMessage('one');
    await screen.findByText('first');

    await sendMessage('two');
    // The 404 is invisible: the answer shows and no error bubble appears.
    expect(await screen.findByText('recovered')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    // The retry after the 404 carried NO sessionId (a brand-new conversation).
    expect(chatQuery).toHaveBeenNthCalledWith(3, {
      chatQueryInDTO: { message: 'two', endUserId: undefined, answerFormat: 'markdown' },
    });

    // And the following turn threads the NEW id from the recovery.
    chatQuery.mockResolvedValueOnce(answer('third', { sessionId: 'sess-new' }));
    await sendMessage('three');
    await screen.findByText('third');
    expect(chatQuery).toHaveBeenNthCalledWith(4, {
      chatQueryInDTO: { message: 'three', endUserId: undefined, sessionId: 'sess-new', answerFormat: 'markdown' },
    });
  });

  it('"New chat" clears the transcript, deletes the old session, and starts fresh', async () => {
    chatQuery.mockResolvedValueOnce(answer('hi there', { sessionId: 'sess-xyz' }));
    deleteChatSession.mockResolvedValue(undefined);
    renderChat();

    // No New-chat control until a conversation exists.
    expect(screen.queryByRole('button', { name: 'New chat' })).toBeNull();

    await sendMessage('hello');
    await screen.findByText('hi there');

    fireEvent.click(screen.getByRole('button', { name: 'New chat' }));

    // Transcript cleared; the control disappears with the (now empty) log.
    expect(screen.queryByText('hi there')).toBeNull();
    expect(screen.queryByRole('button', { name: 'New chat' })).toBeNull();
    // Old session deleted server-side (best-effort).
    await waitFor(() =>
      expect(deleteChatSession).toHaveBeenCalledWith({ sessionId: 'sess-xyz' }),
    );

    // Next message starts a brand-new conversation: no sessionId threaded.
    chatQuery.mockResolvedValueOnce(answer('fresh start', { sessionId: 'sess-2' }));
    await sendMessage('again');
    await screen.findByText('fresh start');
    expect(chatQuery).toHaveBeenLastCalledWith({
      chatQueryInDTO: { message: 'again', endUserId: undefined, answerFormat: 'markdown' },
    });
  });
});

describe('GeminaChat — 401 handling (invalidate + retry once)', () => {
  it('on 401: invalidates, re-mints, retries once, and shows the answer', async () => {
    chatQuery
      .mockRejectedValueOnce(httpError(401))
      .mockResolvedValueOnce(answer('fresh-token answer'));
    const { fetchToken } = renderChat();

    await sendMessage('hello');

    expect(await screen.findByText('fresh-token answer')).toBeTruthy();
    // Two mints (initial + post-invalidate), two clients, different tokens.
    expect(fetchToken).toHaveBeenCalledTimes(2);
    expect(withSessionToken).toHaveBeenCalledTimes(2);
    const firstToken = withSessionToken.mock.calls[0]?.[0];
    const secondToken = withSessionToken.mock.calls[1]?.[0];
    expect(firstToken).not.toBe(secondToken);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('on a second consecutive 401: shows "Session expired" and stops retrying', async () => {
    chatQuery.mockRejectedValueOnce(httpError(401)).mockRejectedValueOnce(httpError(401));
    renderChat();

    await sendMessage('hello');

    expect(await screen.findByText(/session expired/i)).toBeTruthy();
    expect(chatQuery).toHaveBeenCalledTimes(2); // exactly one retry
  });
});

describe('GeminaChat — error states', () => {
  it('429 → human-readable rate-limit message', async () => {
    chatQuery.mockRejectedValueOnce(httpError(429));
    renderChat();

    await sendMessage('too fast');

    expect(
      await screen.findByText(/sending messages too quickly — try again shortly/i),
    ).toBeTruthy();
  });

  it.each([402, 403])('%i → plan-gate message, no Retry', async (status) => {
    chatQuery.mockRejectedValueOnce(httpError(status));
    renderChat();

    await sendMessage('am I entitled?');

    expect(await screen.findByText(/Chat isn't included in your plan/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('403 DOCUMENT_INTELLIGENCE_NOT_IN_PLAN → plan-gate message', async () => {
    chatQuery.mockRejectedValueOnce(
      httpError(403, { errorCode: 'DOCUMENT_INTELLIGENCE_NOT_IN_PLAN' }),
    );
    renderChat();

    await sendMessage('chat?');

    expect(await screen.findByText(/Chat isn't included in your plan/i)).toBeTruthy();
  });

  it('429 CHAT_QUOTA_EXCEEDED → out-of-credits message with the reset hint, no Retry', async () => {
    // Retry-After: 172800s = 2 days.
    chatQuery.mockRejectedValueOnce(
      httpError(429, { errorCode: 'CHAT_QUOTA_EXCEEDED', retryAfter: 172800 }),
    );
    renderChat();

    await sendMessage('one more question');

    expect(await screen.findByText(/out of credits/i)).toBeTruthy();
    expect(screen.getByText(/in about 2 days/i)).toBeTruthy();
    // A blind retry can't succeed here, so no Retry affordance.
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    // And it must NOT read as the transient "sending too quickly" rate limit.
    expect(screen.queryByText(/sending messages too quickly/i)).toBeNull();
  });

  it.each([
    ['with error_code', { errorCode: 'UNPROCESSABLE_ERROR' }],
    ['on bare status', {}],
  ])('422 %s → rephrase message, no Retry (not a server error)', async (_label, opts) => {
    chatQuery.mockRejectedValueOnce(httpError(422, opts));
    renderChat();

    await sendMessage('hi');

    expect(await screen.findByText(/try rephrasing your question/i)).toBeTruthy();
    // The reported bug: a 422 must NOT render as a generic server error.
    expect(screen.queryByText(/something went wrong/i)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('502 BAD_GATEWAY_ERROR → service-unavailable message with a Retry', async () => {
    chatQuery.mockRejectedValueOnce(httpError(502, { errorCode: 'BAD_GATEWAY_ERROR' }));
    renderChat();

    await sendMessage('are you there?');

    expect(
      await screen.findByText(/chat service is temporarily unavailable/i),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('404 CHAT_SESSION_NOT_FOUND on a sessionless turn → conversation-reset message, with Retry', async () => {
    chatQuery.mockRejectedValueOnce(httpError(404, { errorCode: 'CHAT_SESSION_NOT_FOUND' }));
    renderChat();

    await sendMessage('hi');

    expect(await screen.findByText(/no longer available/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('a bare 404 (routing / endpoint not deployed) → service-unavailable, NOT conversation-reset', async () => {
    chatQuery.mockRejectedValueOnce(httpError(404));
    renderChat();

    await sendMessage('hi');

    // A first-turn 404 with no session in play is an endpoint miss, not a
    // stale conversation — must not read as "conversation no longer available".
    expect(await screen.findByText(/temporarily unavailable/i)).toBeTruthy();
    expect(screen.queryByText(/no longer available/i)).toBeNull();
  });

  it("falls back to the server's description for an unmapped status", async () => {
    chatQuery.mockRejectedValueOnce(
      httpError(418, { description: 'The kettle refused the brew.' }),
    );
    renderChat();

    await sendMessage('coffee?');

    expect(await screen.findByText(/the kettle refused the brew/i)).toBeTruthy();
  });

  it('other failures → generic message with a Retry that resends the last message', async () => {
    chatQuery.mockRejectedValueOnce(httpError(500));
    renderChat();

    await sendMessage('flaky question');
    expect(await screen.findByText(/something went wrong/i)).toBeTruthy();

    chatQuery.mockResolvedValueOnce(answer('recovered answer'));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('recovered answer')).toBeTruthy();
    // The error entry is gone and the user bubble was NOT duplicated.
    expect(screen.queryByText(/something went wrong/i)).toBeNull();
    expect(screen.getAllByText('flaky question')).toHaveLength(1);
    expect(chatQuery).toHaveBeenLastCalledWith({
      chatQueryInDTO: { message: 'flaky question', endUserId: undefined, answerFormat: 'markdown' },
    });
  });

  it('a network-level failure (no response) also maps to the generic message', async () => {
    chatQuery.mockRejectedValueOnce(new TypeError('fetch failed'));
    renderChat();

    await sendMessage('offline?');

    expect(await screen.findByText(/something went wrong/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});

describe('GeminaChat — direction handling', () => {
  it('dir="auto" flips the widget to RTL when the user writes Hebrew', async () => {
    chatQuery.mockResolvedValue(answer('42'));
    const { container } = renderChat();
    const root = container.querySelector('.gemina-chat');

    expect(root?.getAttribute('dir')).toBe('ltr');

    await sendMessage('כמה חשבוניות יש לי?');
    await screen.findByText('42');
    expect(root?.getAttribute('dir')).toBe('rtl');
  });

  it('an explicit dir prop also holds inside a markdown answer', async () => {
    chatQuery.mockResolvedValueOnce(answer('Hello **world**\n\n- item', { answerFormat: 'markdown' }));
    renderChat({ dir: 'rtl' });

    await sendMessage('שלום');

    const bold = await screen.findByText('world');
    // No block finds its own direction: the host's choice holds for each.
    expect(bold.closest('.gemina-chat__md')?.querySelector('p[dir], ul[dir], li[dir]')).toBeNull();
    // A bold run still reads by its own letters inside its block.
    expect(bold.style.unicodeBidi).toBe('plaintext');
  });

  it('an explicit dir prop wins over auto-detection', async () => {
    chatQuery.mockResolvedValue(answer('42'));
    const { container } = renderChat({ dir: 'ltr' });

    await sendMessage('כמה חשבוניות יש לי?');
    await screen.findByText('42');
    expect(container.querySelector('.gemina-chat')?.getAttribute('dir')).toBe('ltr');
  });
});

describe('GeminaChat — suggestions and request lifecycle', () => {
  it.each(['suggestion', 'send', 'enter'] as const)('%s uses one normal request and the same callbacks', async (method) => {
    const result = answer('The supplier is Example Ltd.', { citations: ['doc-1'] });
    chatQuery.mockResolvedValue(result);
    const onRequestStarted = vi.fn();
    const onAnswer = vi.fn();
    const onRequestFailed = vi.fn();
    renderChat({ suggestedQuestions: ['Who is the supplier?'], onRequestStarted, onAnswer, onRequestFailed });
    if (method === 'suggestion') {
      fireEvent.click(screen.getByRole('button', { name: 'Who is the supplier?' }));
    } else {
      fireEvent.change(screen.getByLabelText('Chat message'), { target: { value: 'Who is the supplier?' } });
      if (method === 'enter') fireEvent.keyDown(screen.getByLabelText('Chat message'), { key: 'Enter' });
      else fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    }
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith(result));
    expect(chatQuery).toHaveBeenCalledTimes(1);
    expect(chatQuery).toHaveBeenCalledWith(expect.objectContaining({
      chatQueryInDTO: expect.objectContaining({ message: 'Who is the supplier?' }),
    }));
    expect(onRequestStarted).toHaveBeenCalledTimes(1);
    expect(onRequestFailed).not.toHaveBeenCalled();
  });

  it('blocks repeated suggestion clicks while the first request is pending', async () => {
    let resolve!: (value: ReturnType<typeof answer>) => void;
    chatQuery.mockReturnValue(new Promise((r) => { resolve = r; }));
    const onRequestStarted = vi.fn();
    renderChat({ suggestedQuestions: ['What is the total?', 'What is the total?', ' '], onRequestStarted });
    const button = screen.getByRole('button', { name: 'What is the total?' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(chatQuery).toHaveBeenCalledTimes(1));
    expect(onRequestStarted).toHaveBeenCalledTimes(1);
    expect(button.hasAttribute('disabled')).toBe(true);
    resolve(answer('120 USD'));
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
  });

  it('reports a terminal failure and lets an explicit retry notify a new start', async () => {
    const error = httpError(502);
    chatQuery.mockRejectedValueOnce(error).mockResolvedValueOnce(answer('120 USD'));
    const onRequestStarted = vi.fn();
    const onRequestFailed = vi.fn();
    const onAnswer = vi.fn();
    renderChat({ suggestedQuestions: ['What is the total?'], onRequestStarted, onRequestFailed, onAnswer });
    fireEvent.click(screen.getByRole('button', { name: 'What is the total?' }));
    await waitFor(() => expect(onRequestFailed).toHaveBeenCalledWith(error));
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(1));
    expect(onRequestStarted).toHaveBeenCalledTimes(2);
    expect(chatQuery).toHaveBeenCalledTimes(2);
  });
});

describe('GeminaChat — shows end users no "Gemina"', () => {
  // Platforms embed the chat in their own apps; their users expect the app's
  // assistant. Every text the widget itself draws, in every state, says nothing
  // of Gemina (the props a host passes are its own business).
  const visibleText = () => {
    const root = document.querySelector('.gemina-chat');
    const attributes = Array.from(root?.querySelectorAll('*') ?? []).flatMap((element) =>
      ['aria-label', 'title', 'placeholder', 'alt'].map((name) => element.getAttribute(name) ?? ''));
    return [root?.textContent ?? '', ...attributes].join('\n');
  };

  it('empty, waiting, answered and failed', async () => {
    let resolve: (value: unknown) => void = () => undefined;
    chatQuery.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    renderChat({ suggestedQuestions: ['What is the total?'] });
    expect(visibleText()).not.toMatch(/gemina/i);

    await sendMessage('total?');
    expect(visibleText()).not.toMatch(/gemina/i); // "Thinking"
    resolve(answer('42.'));
    await screen.findByText('42.');
    expect(visibleText()).not.toMatch(/gemina/i);

    // A doubtful answer with citations: its banner and chips.
    chatQuery.mockReset();
    chatQuery.mockResolvedValue(answer('Maybe 41.', {
      confident: false,
      citations: [{ documentId: 'd1', fileName: 'invoice.pdf', snippet: 'total 41' }],
    }));
    await sendMessage('total again?');
    await screen.findByText('Maybe 41.');
    expect(visibleText()).not.toMatch(/gemina/i);

    // Every failure the widget words itself: by status, and by the codes that refine one.
    const failures: [number, { errorCode?: string; retryAfter?: number }][] = [
      [401, {}], [403, {}], [403, { errorCode: 'DOCUMENT_INTELLIGENCE_NOT_IN_PLAN' }],
      [404, {}], [404, { errorCode: 'CHAT_SESSION_NOT_FOUND' }], [422, {}],
      [422, { errorCode: 'UNPROCESSABLE_ERROR' }], [429, {}],
      [429, { errorCode: 'CHAT_QUOTA_EXCEEDED', retryAfter: 7200 }], [500, {}],
      [502, { errorCode: 'BAD_GATEWAY_ERROR' }], [503, {}],
    ];
    for (const [index, [status, opts]] of failures.entries()) {
      chatQuery.mockReset();
      chatQuery.mockRejectedValue(httpError(status, opts));
      await sendMessage(`q${index}`);
      await waitFor(() => expect(document.querySelectorAll('.gemina-chat__msg--error').length).toBe(index + 1));
    }
    expect(visibleText()).not.toMatch(/gemina/i);
  });
});

describe('GeminaChat — the greeting is typed, one message after another', () => {
  const bubbles = () => Array.from(document.querySelectorAll('.gemina-chat__msg--greeting:not(.gemina-chat__msg--coming)')).map((b) => b.textContent);
  const typing = () => document.querySelector('.gemina-chat__typing--greeting');
  const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  // A reduced-motion preference the test can change while the chat is open.
  const reducedMotion = (reduce: boolean) => {
    let listeners: ((event: { matches: boolean }) => void)[] = [];
    const query = {
      matches: reduce,
      addEventListener: (_: string, listener: (event: { matches: boolean }) => void) => { listeners.push(listener); },
      removeEventListener: (_: string, listener: (event: { matches: boolean }) => void) => {
        listeners = listeners.filter((kept) => kept !== listener);
      },
    };
    window.matchMedia = vi.fn().mockReturnValue(query) as unknown as typeof window.matchMedia;
    return (next: boolean) => act(() => {
      query.matches = next;
      listeners.forEach((listener) => listener({ matches: next }));
    });
  };
  const questions = () => screen.queryByRole('button', { name: 'What is the total?' });
  const original = window.matchMedia;
  afterEach(() => {
    vi.useRealTimers();
    window.matchMedia = original;
  });

  it('shows "typing", then each message in turn, then the suggested questions', () => {
    vi.useFakeTimers();
    renderChat({ greeting: ['Hi!', 'Ask me about your invoices.'], suggestedQuestions: ['What is the total?'] });

    expect(bubbles()).toEqual([]);
    // Every message still to come holds its place, unseen and unread; the dots sit in the next one's.
    const coming = Array.from(document.querySelectorAll('.gemina-chat__msg--coming'));
    expect(coming.map((b) => b.textContent)).toEqual(['Hi!', 'Ask me about your invoices.']);
    expect(coming.every((b) => b.getAttribute('aria-hidden') === 'true' && getComputedStyle(b).visibility === 'hidden')).toBe(true);
    expect(typing()?.parentElement).toBe(coming[0]);
    expect(screen.queryByRole('button', { name: 'What is the total?' })).toBeNull();
    // The row keeps its place, unseen, so nothing moves when it appears.
    const row = document.querySelector('.gemina-chat__suggestions');
    expect(row?.classList.contains('gemina-chat__suggestions--waiting')).toBe(true);
    expect(getComputedStyle(row as Element).visibility).toBe('hidden');

    wait(273); // 250 + 8 per character of "Hi!" is 274 ms
    expect(bubbles()).toEqual([]);
    wait(1);
    expect(bubbles()).toEqual(['Hi!']);
    expect(typing()?.parentElement?.textContent).toBe('Ask me about your invoices.');
    expect(questions()).toBeNull();

    wait(465); // 250 + 8 × 27 characters is 466 ms
    expect(bubbles()).toEqual(['Hi!']);
    expect(questions()).toBeNull();
    wait(1);
    expect(bubbles()).toEqual(['Hi!', 'Ask me about your invoices.']);
    expect(typing()).toBeNull();
    expect(questions()).toBeTruthy();
    expect(document.querySelector('.gemina-chat__suggestions--waiting')).toBeNull();
  });

  it('shows the whole greeting at once when the user starts typing', () => {
    vi.useFakeTimers();
    renderChat({ greeting: ['Hi!', 'Ask me anything.'] });

    fireEvent.change(screen.getByLabelText('Chat message'), { target: { value: 'h' } });
    expect(bubbles()).toEqual(['Hi!', 'Ask me anything.']);
    expect(typing()).toBeNull();

    fireEvent.change(screen.getByLabelText('Chat message'), { target: { value: '' } });
    expect(bubbles()).toEqual(['Hi!', 'Ask me anything.']);
  });

  it('stays whole once the user has begun, even if the host adds a message', () => {
    vi.useFakeTimers();
    const { rerender, tokenManager } = renderChat({ greeting: ['Hi!'] });
    fireEvent.change(screen.getByLabelText('Chat message'), { target: { value: 'h' } });
    fireEvent.change(screen.getByLabelText('Chat message'), { target: { value: '' } });
    rerender(<GeminaChat tokenManager={tokenManager} greeting={['Hi!', 'One more thing.']} />);
    expect(bubbles()).toEqual(['Hi!', 'One more thing.']);
    expect(typing()).toBeNull();
  });

  it('types a message the host adds after shortening the greeting', () => {
    vi.useFakeTimers();
    const { rerender, tokenManager } = renderChat({ greeting: ['Hi!', 'Two.'] });
    wait(1000);
    wait(1000);
    expect(bubbles()).toEqual(['Hi!', 'Two.']);
    rerender(<GeminaChat tokenManager={tokenManager} greeting={['Hi!']} />);
    rerender(<GeminaChat tokenManager={tokenManager} greeting={['Hi!', 'Three.']} />);
    expect(bubbles()).toEqual(['Hi!']);
    expect(typing()).not.toBeNull();
  });

  it('leaves no timer behind when the chat goes away mid-greeting', () => {
    vi.useFakeTimers();
    const before = vi.getTimerCount();
    const { unmount } = renderChat({ greeting: ['Hi!', 'Two.'] });
    expect(vi.getTimerCount()).toBeGreaterThan(before);
    unmount();
    expect(vi.getTimerCount()).toBe(before);
  });

  it('a new conversation\'s greeting is new nodes, so it is announced again', async () => {
    chatQuery.mockResolvedValue(answer('42.'));
    deleteChatSession.mockResolvedValue(undefined);
    reducedMotion(true);
    renderChat({ greeting: ['Hi!'] });
    await screen.findByText('Hi!');
    const first = document.querySelector('.gemina-chat__msg--greeting');
    await sendMessage('total?');
    await screen.findByText('42.');
    // Focus comes once the new conversation is drawn: the old answer is gone by then.
    let answerAtFocus: boolean | undefined;
    screen.getByLabelText('Chat message').addEventListener('focus', () => {
      answerAtFocus = screen.queryByText('42.') !== null;
    });
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }), { detail: 0 });
    expect(answerAtFocus).toBe(false);
    const again = document.querySelector('.gemina-chat__msg--greeting');
    expect(again?.textContent).toBe('Hi!');
    expect(again).not.toBe(first);
    // From the keyboard, focus goes on to the text box.
    expect(document.activeElement).toBe(screen.getByLabelText('Chat message'));
  });

  it('draws the dots on the assistant side in a right-to-left chat', () => {
    renderChat({ greeting: ['שלום'], dir: 'rtl' });
    const css = document.head.querySelector('style[data-gemina-chat]')?.textContent ?? '';
    expect(css).toMatch(/\.gemina-chat\[dir="rtl"\] \.gemina-chat__typing \{\s*align-self: flex-end;/);
  });

  it('shows the whole greeting at once to a user who prefers reduced motion', () => {
    reducedMotion(true);
    renderChat({ greeting: ['Hi!', 'Ask me anything.'] });
    expect(bubbles()).toEqual(['Hi!', 'Ask me anything.']);
    expect(typing()).toBeNull();
  });

  it('follows the preference as it changes, and never takes a message back', () => {
    vi.useFakeTimers();
    const prefer = reducedMotion(false);
    renderChat({ greeting: ['Hi!', 'Ask me anything.', 'Or pick a question.'] });
    wait(274);
    expect(bubbles()).toEqual(['Hi!']);

    prefer(true);
    expect(bubbles()).toEqual(['Hi!', 'Ask me anything.', 'Or pick a question.']);
    prefer(false);
    expect(bubbles()).toEqual(['Hi!', 'Ask me anything.', 'Or pick a question.']);
    expect(typing()).toBeNull();
  });

  it('types it again after "New chat"', async () => {
    chatQuery.mockResolvedValue(answer('42.'));
    deleteChatSession.mockResolvedValue(undefined);
    reducedMotion(false);
    renderChat({ greeting: ['Hi!', 'Ask me anything.'] });
    await sendMessage('total?');
    await screen.findByText('42.');

    vi.useFakeTimers();
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
    expect(bubbles()).toEqual([]);
    expect(typing()).not.toBeNull();
    wait(1000); // each message's pause starts once the one before it is shown
    wait(1000);
    expect(bubbles()).toEqual(['Hi!', 'Ask me anything.']);
  });
});

describe('GeminaChat — "New chat" never shows the last greeting first', () => {
  it('the first commit of the new conversation already has only the dots', async () => {
    chatQuery.mockResolvedValue(answer('42.'));
    deleteChatSession.mockResolvedValue(undefined);
    // What the page holds at each commit: a frame the browser could paint.
    const commits: { bubbles: number; dots: boolean; answer: boolean }[] = [];
    const record = () => commits.push({
      bubbles: document.querySelectorAll('.gemina-chat__msg--greeting:not(.gemina-chat__msg--coming)').length,
      dots: document.querySelector('.gemina-chat__typing--greeting') !== null,
      answer: screen.queryByText('42.') !== null,
    });
    const { tokenManager } = makeManager();
    render(
      <Profiler id="chat" onRender={record}>
        <GeminaChat tokenManager={tokenManager} greeting={['Hi!', 'Ask me anything.']} />
      </Profiler>,
    );
    await sendMessage('total?');
    await screen.findByText('42.');

    commits.length = 0;
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
    const reset = commits.findIndex((commit) => !commit.answer);
    expect(reset).toBeGreaterThanOrEqual(0);
    expect(commits[reset]).toEqual({ bubbles: 0, dots: true, answer: false });
  });
});

describe('GeminaChat — when suggestions are shown', () => {
  it('"always" (the default) keeps them under the conversation', async () => {
    chatQuery.mockResolvedValue(answer('42.'));
    renderChat({ suggestedQuestions: ['What is the total?'] });

    await sendMessage('hi');
    await screen.findByText('42.');
    expect(screen.getByRole('button', { name: 'What is the total?' })).toBeTruthy();
  });

  it('"atStart" shows them only before the first message, and again after "New chat"', async () => {
    chatQuery.mockResolvedValue(answer('42.'));
    deleteChatSession.mockResolvedValue(undefined);
    renderChat({ suggestedQuestions: ['What is the total?'], suggestedQuestionsShown: 'atStart' });

    fireEvent.click(screen.getByRole('button', { name: 'What is the total?' }));
    await screen.findByText('42.');
    expect(screen.queryByRole('button', { name: 'What is the total?' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
    expect(screen.getByRole('button', { name: 'What is the total?' })).toBeTruthy();
  });

  it('a suggested question chosen from the keyboard hands focus to the text box; a tap does not', async () => {
    chatQuery.mockResolvedValue(answer('42.'));
    deleteChatSession.mockResolvedValue(undefined);
    renderChat({ suggestedQuestions: ['What is the total?'], suggestedQuestionsShown: 'atStart' });

    const keyboard = screen.getByRole('button', { name: 'What is the total?' });
    keyboard.focus();
    fireEvent.click(keyboard, { detail: 0 });
    expect(document.activeElement).toBe(screen.getByLabelText('Chat message'));
    await screen.findByText('42.');

    fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.click(screen.getByRole('button', { name: 'What is the total?' }), { detail: 1 });
    expect(document.activeElement).not.toBe(screen.getByLabelText('Chat message'));
  });

  it('a suggested question leaves an unsent draft in the box', async () => {
    chatQuery.mockResolvedValue(answer('42.'));
    renderChat({ suggestedQuestions: ['What is the total?'] });

    const input = screen.getByLabelText('Chat message') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'my own question' } });
    fireEvent.click(screen.getByRole('button', { name: 'What is the total?' }));
    await screen.findByText('42.');

    expect(input.value).toBe('my own question');
    expect(chatQuery).toHaveBeenCalledTimes(1);
    expect(chatQuery.mock.calls[0]?.[0]?.chatQueryInDTO.message).toBe('What is the total?');
  });
});

describe('GeminaChat — scrolling', () => {
  it('shows an empty conversation from its start, and the newest message once there is one', async () => {
    chatQuery.mockResolvedValue(answer('42.'));
    const scrolls: number[] = [];
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTop');
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 900 });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      get: () => 0,
      set(value: number) { if ((this as HTMLElement).getAttribute('role') === 'log') scrolls.push(value); },
    });
    try {
      renderChat({ greeting: 'Hi!' });
      expect(scrolls.at(-1)).toBe(0);

      await sendMessage('hi');
      await screen.findByText('42.');
      expect(scrolls.at(-1)).toBe(900);
    } finally {
      delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
      if (original) Object.defineProperty(HTMLElement.prototype, 'scrollTop', original);
      else delete (HTMLElement.prototype as { scrollTop?: number }).scrollTop;
    }
  });
});

describe('GeminaChatAnswer — one answer outside the widget', () => {
  it('draws a stored markdown answer the way the widget does, with the stylesheet in place', () => {
    document.head.querySelectorAll('style[data-gemina-chat]').forEach((style) => style.remove());

    const { container } = render(
      <GeminaChatAnswer text={'Total: **4,200**\n\n| A |\n|--|\n| 1 |\n\n![x](https://t.example/p.png)'} format="markdown" />,
    );

    expect(container.querySelector('strong')?.textContent).toBe('4,200');
    expect(container.querySelector('.gemina-chat__md-table table')).not.toBeNull();
    expect(container.querySelector('img, a')).toBeNull();
    expect(document.head.querySelectorAll('style[data-gemina-chat]')).toHaveLength(1);
    const root = container.firstElementChild as HTMLElement;
    expect(root.className).toBe('gemina-chat-answer');
    expect(root.getAttribute('dir')).toBe('auto');
  });

  it.each([['plain'], [null], [undefined], ['html']])(
    'shows the text as it is when the format is %s',
    (format) => {
      const { container } = render(<GeminaChatAnswer text={'SKU **A_1** costs 5 * 3'} format={format} />);

      const root = container.firstElementChild as HTMLElement;
      expect(root.textContent).toBe('SKU **A_1** costs 5 * 3');
      expect(root.classList.contains('gemina-chat-answer--plain')).toBe(true);
      expect(root.querySelector('strong')).toBeNull();
    },
  );

  it('a fixed direction holds for every block, and a class name is added', () => {
    const { container } = render(
      <GeminaChatAnswer text={'Hello\n\n- item'} format="markdown" dir="rtl" className="mine" />,
    );

    const root = container.firstElementChild as HTMLElement;
    expect(root.getAttribute('dir')).toBe('rtl');
    expect(root.classList.contains('mine')).toBe(true);
    expect(root.querySelector('[dir="auto"]')).toBeNull();
  });
});
