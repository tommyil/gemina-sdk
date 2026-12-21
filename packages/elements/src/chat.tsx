/**
 * <GeminaChat> — drop-in chat UI over Gemina Document Intelligence.
 *
 * Auth flows exclusively through a {@link GeminaTokenManager}: the component
 * asks it for a short-lived session token per turn and calls
 * `POST /v1/chat/query` through `@gemina/sdk`. It never sees — and cannot
 * accept — a Gemina API key (the token manager throws on API-key-shaped
 * credentials).
 *
 * SSR-safe: no `window`/`document` access at import time; styles are
 * injected on mount.
 */
import { useCallback, useEffect, useInsertionEffect, useRef, useState } from 'react';
import type * as React from 'react';
import { GeminaClient } from '@gemina/sdk';
import type { ChatQueryOutDTO } from '@gemina/sdk';
import { MarkdownAnswer } from './internal/markdown-answer';
import { greetingMessages, useTypedGreeting } from './internal/typed-greeting';
import {
  getResponseLike,
  httpStatus,
  readErrorEnvelope,
  refusedUnknownField,
} from './internal/response-like';
import type { GeminaTokenManager } from './token-manager';
import { VERSION } from './version';

/** Visual theme. `"auto"` follows `prefers-color-scheme`. */
export type GeminaChatTheme = 'light' | 'dark' | 'auto';

/**
 * Text direction. `"auto"` flips the widget to RTL when the user's latest
 * message contains Hebrew, and lets each bubble resolve its own direction.
 */
export type GeminaChatDirection = 'ltr' | 'rtl' | 'auto';

/**
 * How answers are asked for. `"markdown"`: tables, lists and bold, drawn by
 * the component. `"plain"`: plain text, shown as it is.
 */
export type GeminaChatAnswerFormat = 'markdown' | 'plain';

/** When the suggested questions are shown: always, or only before the first message. */
export type GeminaChatSuggestionsShown = 'always' | 'atStart';

const MARKDOWN_ANSWER: GeminaChatAnswerFormat = 'markdown';
const PLAIN_ANSWER: GeminaChatAnswerFormat = 'plain';

export interface GeminaChatProps {
  /** Token source. Required — see {@link GeminaTokenManager}. */
  tokenManager: GeminaTokenManager;
  /** Gemina API base URL (default `https://api.gemina.co`). */
  baseUrl?: string;
  /**
   * Optional end-user id forwarded with each query. On the session-token
   * path the token's SIGNED scope always wins server-side — this is a
   * hint, not a security control.
   */
  endUserId?: string;
  /** Visual theme (default `"auto"`). */
  theme?: GeminaChatTheme;
  /** Text direction (default `"auto"`). */
  dir?: GeminaChatDirection;
  /** Input placeholder text. */
  placeholder?: string;
  /**
   * How answers are asked for (default `"markdown"`). A markdown answer is
   * drawn as tables, lists and bold; it draws no image, no link and no HTML,
   * whatever the answer text holds. `"plain"` asks for plain text and sends
   * the request this component sent before it knew markdown. Either way an
   * answer is drawn as markdown only when the server says it is markdown
   * (`answerFormat` on the response, API 1.19.0 or later), and `onAnswer`
   * receives the server's text as it came: markdown source for a markdown
   * answer.
   */
  answerFormat?: GeminaChatAnswerFormat;
  /**
   * Header text — whatever identity the embedding platform wants the chat
   * to carry: a brand ("Acme Invoices"), an assistant persona ("Gemina's
   * AI Rep"), anything. Text only, rendered verbatim. When set, the header
   * is always visible; without it the header appears only once a
   * conversation has started (to host "New chat"). Colors and fonts are
   * themeable separately via the `--gemina-chat-*` CSS variables
   * (including `--gemina-chat-header-bg` for the header bar).
   */
  title?: string;
  /**
   * Plain text shown centered in the empty conversation area until the
   * first message. Use it to set expectations about what the assistant
   * can and can't see (e.g. "Answers come from your indexed document
   * data"). Newlines split it into separately spaced paragraphs — no
   * markup, so the string stays safe and portable.
   */
  intro?: string;
  /**
   * The assistant's opening message, or messages: shown first in every
   * conversation, before the user writes and after "New chat". A string is
   * one message; an array is several, one bubble each. They arrive one after
   * another, each after a short "typing" pause, as a person would send them;
   * all at once when the user starts typing or prefers reduced motion. Plain
   * text; newlines split a message into paragraphs, with no markup. Drawn by
   * the component only: not sent to the server and not part of the
   * conversation the server keeps. Suggested questions wait for the last one.
   */
  greeting?: string | readonly string[];
  /** Called with the cited `documentId` when a citation chip is clicked. */
  onCitationClick?: (documentId: string) => void;
  /** Questions shown as keyboard-accessible buttons. Uses the normal send path. */
  suggestedQuestions?: readonly string[];
  /**
   * When the suggested questions are shown (default `"always"`). `"atStart"`:
   * only while the conversation is empty, as examples to begin with; they
   * come back with "New chat".
   */
  suggestedQuestionsShown?: GeminaChatSuggestionsShown;
  /** One notification per user send, including an explicit retry. No message text is passed. */
  onRequestStarted?: () => void;
  /** A completed server answer. Consumers must verify their own outcome rules. */
  onAnswer?: (answer: ChatQueryOutDTO) => void;
  /** A terminal request failure, after the normal authentication retry. */
  onRequestFailed?: (error: unknown) => void;
  /** Extra class name(s) for the root element (e.g. to override CSS vars). */
  className?: string;
}

interface UserMessage {
  id: number;
  role: 'user';
  text: string;
}

interface AssistantMessage {
  id: number;
  role: 'assistant';
  text: string;
  /** What the server said the text is written in; decides how it is drawn. */
  format: GeminaChatAnswerFormat;
  citations: string[];
  confident: boolean;
}

interface ErrorMessage {
  id: number;
  role: 'error';
  text: string;
  /** Present only when a retry is offered; holds the original user text. */
  retryText?: string;
}

type ChatMessage = UserMessage | AssistantMessage | ErrorMessage;

/** `Omit` that distributes over each member of a union. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

type ChatMessageInput = DistributiveOmit<ChatMessage, 'id'>;

/** Hebrew Unicode block (U+0590–U+05FF). */
const HEBREW_RE = /[\u0590-\u05FF]/;

// Stable backend error codes. These survive production's `detail`-stripping
// (see the chat-pricing handoff); we switch on HTTP status first and refine
// with these where the same status can mean two different things.
const ERR_CHAT_QUOTA_EXCEEDED = 'CHAT_QUOTA_EXCEEDED';
const ERR_DI_NOT_IN_PLAN = 'DOCUMENT_INTELLIGENCE_NOT_IN_PLAN';
const ERR_UNPROCESSABLE = 'UNPROCESSABLE_ERROR';
const ERR_BAD_GATEWAY = 'BAD_GATEWAY_ERROR';
// A conversation id that the server no longer knows (24h idle TTL, explicit
// reset, or end-user scope drift). A turn that CARRIED a session and 404s is
// this by construction — the chat/query handler raises 404 for nothing else —
// so the component drops the id and restarts the conversation transparently.
const ERR_CHAT_SESSION_NOT_FOUND = 'CHAT_SESSION_NOT_FOUND';

interface ChatErrorInfo {
  status: number | undefined;
  errorCode: string | undefined;
  /** Human-readable server fallback (`errors[0].description`). */
  description: string | undefined;
  /** Whole seconds until reset, from the `Retry-After` header (429). */
  retryAfterSeconds: number | undefined;
}

/**
 * Read what the backend actually sent on an error. Only the HTTP status, the
 * stable `errors[0].error_code` / `description`, and the `Retry-After` header
 * are reliable across environments — production strips `errors[0].detail`, so
 * we never touch it. The envelope parsing (with its defensive clone/json
 * dance) lives in `readErrorEnvelope`; only the `Retry-After` header handling
 * is chat-specific.
 */
async function readChatError(error: unknown): Promise<ChatErrorInfo> {
  const envelope = await readErrorEnvelope(error);
  const info: ChatErrorInfo = { ...envelope, retryAfterSeconds: undefined };

  const rawRetryAfter = getResponseLike(error)?.headers?.get?.('retry-after');
  if (rawRetryAfter !== null && rawRetryAfter !== undefined) {
    const seconds = Number(rawRetryAfter);
    if (Number.isFinite(seconds) && seconds > 0) {
      info.retryAfterSeconds = seconds;
    }
  }
  return info;
}

const SESSION_EXPIRED_TEXT = 'Session expired — please reload the page or sign in again.';
const CONVERSATION_RESET_TEXT =
  'This conversation is no longer available — send your message again to start a new one.';
const RATE_LIMIT_TEXT = "You're sending messages too quickly — try again shortly.";
const PLAN_GATE_TEXT = "Chat isn't included in your plan.";
const UNANSWERABLE_TEXT = "We couldn't answer that. Try rephrasing your question.";
const SERVICE_UNAVAILABLE_TEXT = 'The chat service is temporarily unavailable. Please try again.';
const GENERIC_ERROR_TEXT = "Something went wrong and your message wasn't answered.";

/** Friendly "resets in about N days/hours/minutes" from Retry-After seconds. */
function formatResetHint(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
    return 'at the next billing cycle';
  }
  const days = Math.round(seconds / 86400);
  if (days >= 1) {
    return `in about ${days} day${days === 1 ? '' : 's'}`;
  }
  const hours = Math.round(seconds / 3600);
  if (hours >= 1) {
    return `in about ${hours} hour${hours === 1 ? '' : 's'}`;
  }
  const minutes = Math.max(1, Math.round(seconds / 60));
  return `in about ${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/**
 * Map a chat error to the bubble we render. Switches on HTTP status, refined by
 * the stable backend `error_code`. `retryText` is set only when resending the
 * same text could plausibly succeed — never for quota / plan / validation
 * outcomes, where an identical retry would just fail the same way.
 */
function describeChatError(info: ChatErrorInfo, originalText: string): ChatMessageInput {
  const { status, errorCode } = info;

  // Over the included cap AND out of credits — the chat is blocked. Retrying
  // won't help; point at the reset time from the Retry-After header.
  if (status === 429 && errorCode === ERR_CHAT_QUOTA_EXCEEDED) {
    return {
      role: 'error',
      text: `You've used your included chats and are out of credits. Included chats reset ${formatResetHint(
        info.retryAfterSeconds,
      )}.`,
    };
  }
  // Any other 429 is a transient rate limit — a retry after a moment is fine.
  if (status === 429) {
    return { role: 'error', text: RATE_LIMIT_TEXT, retryText: originalText };
  }
  // Document Intelligence not in the plan/contract. NOT an auth failure.
  if (status === 402 || status === 403 || errorCode === ERR_DI_NOT_IN_PLAN) {
    return { role: 'error', text: PLAN_GATE_TEXT };
  }
  // Session expired — only surfaces after the 401-invalidate-retry-once path
  // has already failed a second time.
  if (status === 401) {
    return { role: 'error', text: SESSION_EXPIRED_TEXT };
  }
  // A stale conversation id that slipped past the transparent restart — only
  // the stable error_code reliably means "the conversation is gone". A bare 404
  // is a routing/gateway miss (e.g. the endpoint isn't deployed), which reads
  // better as a transient service error than a confusing "conversation reset".
  if (errorCode === ERR_CHAT_SESSION_NOT_FOUND) {
    return { role: 'error', text: CONVERSATION_RESET_TEXT, retryText: originalText };
  }
  if (status === 404) {
    return { role: 'error', text: SERVICE_UNAVAILABLE_TEXT, retryText: originalText };
  }
  // The question couldn't be answered (e.g. no searchable text). Expected, not
  // a server error — invite a rephrase rather than a blind retry.
  if (status === 422 || errorCode === ERR_UNPROCESSABLE) {
    return { role: 'error', text: UNANSWERABLE_TEXT };
  }
  // Chat backend timed out / unreachable — transient, offer retry.
  if (status === 502 || errorCode === ERR_BAD_GATEWAY) {
    return { role: 'error', text: SERVICE_UNAVAILABLE_TEXT, retryText: originalText };
  }
  // Anything else (incl. 500): prefer the server's description if it sent one.
  return {
    role: 'error',
    text: info.description ?? GENERIC_ERROR_TEXT,
    retryText: originalText,
  };
}

/**
 * The API reports citations as an array of `documentId` strings; normalize
 * defensively so `{ documentId }` objects also work if the shape evolves.
 */
function normalizeCitations(citations: unknown): string[] {
  if (!Array.isArray(citations)) {
    return [];
  }
  const ids: string[] = [];
  for (const item of citations) {
    if (typeof item === 'string' && item.length > 0) {
      ids.push(item);
    } else if (
      item !== null &&
      typeof item === 'object' &&
      typeof (item as { documentId?: unknown }).documentId === 'string'
    ) {
      ids.push((item as { documentId: string }).documentId);
    }
  }
  return ids;
}

// --- Styles -----------------------------------------------------------------
// Hand-rolled, no UI deps. Everything is scoped under .gemina-chat and driven
// by CSS custom properties so host apps can re-theme without touching the DOM.

const DARK_VARS = `
  --gemina-chat-bg: #101418;
  --gemina-chat-fg: #e6e9ee;
  --gemina-chat-border: #2a323c;
  --gemina-chat-accent: #4c8dff;
  --gemina-chat-accent-fg: #ffffff;
  --gemina-chat-assistant-bg: #1c232b;
  --gemina-chat-assistant-fg: #e6e9ee;
  --gemina-chat-muted: #98a2b3;
  --gemina-chat-error: #f97066;
  --gemina-chat-low-confidence: #f7b27a;
`;

const CHAT_CSS = `
.gemina-chat {
  --gemina-chat-bg: #ffffff;
  --gemina-chat-fg: #1a1d21;
  --gemina-chat-border: #d9dce1;
  --gemina-chat-accent: #2f6fed;
  --gemina-chat-accent-fg: #ffffff;
  --gemina-chat-assistant-bg: #f2f4f7;
  --gemina-chat-assistant-fg: #1a1d21;
  --gemina-chat-muted: #667085;
  --gemina-chat-error: #b42318;
  --gemina-chat-low-confidence: #b54708;
  --gemina-chat-header-bg: transparent;
  --gemina-chat-radius: 10px;
  --gemina-chat-font: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;

  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  min-height: 320px;
  max-height: 600px;
  background: var(--gemina-chat-bg);
  color: var(--gemina-chat-fg);
  border: 1px solid var(--gemina-chat-border);
  border-radius: var(--gemina-chat-radius);
  font-family: var(--gemina-chat-font);
  font-size: 14px;
  line-height: 1.5;
}
.gemina-chat *, .gemina-chat *::before, .gemina-chat *::after { box-sizing: border-box; }
.gemina-chat--dark { ${DARK_VARS} }
@media (prefers-color-scheme: dark) {
  .gemina-chat--auto { ${DARK_VARS} }
}
.gemina-chat__header {
  display: flex;
  align-items: center;
  /* Guaranteed minimum separation. The pushing itself is the button's
     auto margin below — NOT a margin on the title, whose dir="auto" can
     resolve opposite to the widget (English title in an RTL chat) and
     collapse an inline-aware margin to the wrong side. */
  gap: 12px;
  flex: 0 0 auto;
  padding: 6px 10px;
  border-bottom: 1px solid var(--gemina-chat-border);
  background: var(--gemina-chat-header-bg);
}
.gemina-chat__title {
  font-size: 13px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.gemina-chat__newchat {
  margin-inline-start: auto;
  flex-shrink: 0;
  font: inherit;
  font-size: 12px;
  padding: 3px 10px;
  border-radius: var(--gemina-chat-radius);
  border: 1px solid var(--gemina-chat-border);
  background: transparent;
  color: var(--gemina-chat-accent);
  cursor: pointer;
}
.gemina-chat__newchat:hover:not(:disabled) { border-color: var(--gemina-chat-accent); }
.gemina-chat__newchat:disabled { opacity: 0.5; cursor: default; }
.gemina-chat__log {
  flex: 1;
  overflow-y: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.gemina-chat__msg {
  max-width: 85%;
  padding: 8px 12px;
  border-radius: var(--gemina-chat-radius);
  white-space: pre-wrap;
  overflow-wrap: break-word;
}
.gemina-chat__msg--markdown {
  white-space: normal;
}
.gemina-chat-answer {
  overflow-wrap: break-word;
}
.gemina-chat-answer--plain {
  white-space: pre-wrap;
}
.gemina-chat__md {
  /* Inside <GeminaChat> these are the widget's own tokens. <GeminaChatAnswer>
     stands alone in a host page: without the tokens, the rules follow the
     host's text colour, so they suit a light and a dark page alike. */
  --gemina-chat-md-rule: var(--gemina-chat-border, color-mix(in srgb, currentColor 20%, transparent));
  --gemina-chat-md-muted: var(--gemina-chat-muted, color-mix(in srgb, currentColor 65%, transparent));
}
.gemina-chat__md > div > :first-child {
  margin-top: 0;
}
.gemina-chat__md > div > :last-child {
  margin-bottom: 0;
}
.gemina-chat__md p,
.gemina-chat__md ul,
.gemina-chat__md ol,
.gemina-chat__md pre,
.gemina-chat__md blockquote,
.gemina-chat__md-table {
  margin: 0 0 8px;
}
.gemina-chat__md h3,
.gemina-chat__md h4 {
  margin: 12px 0 4px;
  font-size: 1em;
  font-weight: 600;
  line-height: 1.35;
}
.gemina-chat__md h4 {
  color: var(--gemina-chat-md-muted);
}
.gemina-chat__md ul,
.gemina-chat__md ol {
  padding-inline-start: 1.4em;
}
.gemina-chat__md li + li {
  margin-top: 2px;
}
.gemina-chat__md li > ul,
.gemina-chat__md li > ol {
  margin: 2px 0 0;
}
.gemina-chat__md code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.9em;
  padding: 1px 4px;
  border: 1px solid var(--gemina-chat-md-rule);
  border-radius: 4px;
  overflow-wrap: anywhere;
}
.gemina-chat__md pre {
  overflow-x: auto;
  padding: 8px 10px;
  border: 1px solid var(--gemina-chat-md-rule);
  border-radius: 6px;
  white-space: pre;
}
.gemina-chat__md pre code {
  padding: 0;
  border: 0;
  overflow-wrap: normal;
}
.gemina-chat__md blockquote {
  margin-inline: 0;
  padding-inline-start: 10px;
  border-inline-start: 2px solid var(--gemina-chat-md-rule);
  color: var(--gemina-chat-md-muted);
}
.gemina-chat__md hr {
  margin: 10px 0;
  border: 0;
  border-top: 1px solid var(--gemina-chat-md-rule);
}
.gemina-chat__md-table {
  overflow-x: auto;
}
.gemina-chat__md-table:focus-visible {
  outline: 2px solid var(--gemina-chat-accent, currentColor);
  outline-offset: 2px;
}
.gemina-chat__md table {
  border-collapse: collapse;
  font-size: 0.93em;
  font-variant-numeric: tabular-nums;
}
.gemina-chat__md th,
.gemina-chat__md td {
  padding-block: 5px;
  padding-inline: 0 16px;
  text-align: start;
  vertical-align: top;
}
.gemina-chat__md th:last-child,
.gemina-chat__md td:last-child {
  padding-inline-end: 0;
}
.gemina-chat__md th {
  font-weight: 600;
  white-space: nowrap;
  border-bottom: 1px solid currentColor;
}
.gemina-chat__md td {
  border-bottom: 1px solid var(--gemina-chat-md-rule);
}
.gemina-chat__md tbody tr:last-child td {
  border-bottom: 0;
}
.gemina-chat__md-plain {
  white-space: pre-wrap;
}
.gemina-chat__msg--user {
  align-self: flex-end;
  background: var(--gemina-chat-accent);
  color: var(--gemina-chat-accent-fg);
}
.gemina-chat--rtl .gemina-chat__msg--user, .gemina-chat[dir="rtl"] .gemina-chat__msg--user {
  align-self: flex-start;
}
.gemina-chat--rtl .gemina-chat__msg--assistant, .gemina-chat[dir="rtl"] .gemina-chat__msg--assistant,
.gemina-chat--rtl .gemina-chat__typing, .gemina-chat[dir="rtl"] .gemina-chat__typing {
  align-self: flex-end;
}
.gemina-chat__msg--assistant {
  align-self: flex-start;
  background: var(--gemina-chat-assistant-bg);
  color: var(--gemina-chat-assistant-fg);
}
.gemina-chat__msg--low-confidence {
  border: 1px dashed var(--gemina-chat-low-confidence);
}
.gemina-chat__low-confidence-note {
  margin-top: 6px;
  font-size: 12px;
  color: var(--gemina-chat-low-confidence);
}
.gemina-chat__citations {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 6px;
}
.gemina-chat__citation {
  font: inherit;
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--gemina-chat-border);
  background: transparent;
  color: var(--gemina-chat-accent);
  cursor: pointer;
}
.gemina-chat__citation:hover { border-color: var(--gemina-chat-accent); }
.gemina-chat__msg--error {
  align-self: flex-start;
  background: transparent;
  border: 1px solid var(--gemina-chat-error);
  color: var(--gemina-chat-error);
}
.gemina-chat__retry {
  font: inherit;
  font-size: 12px;
  margin-top: 6px;
  display: block;
  padding: 2px 10px;
  border-radius: var(--gemina-chat-radius);
  border: 1px solid var(--gemina-chat-error);
  background: transparent;
  color: var(--gemina-chat-error);
  cursor: pointer;
}
.gemina-chat__intro {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: auto;
  max-width: 46ch;
  padding: 16px;
  text-align: center;
  font-size: 13px;
  color: var(--gemina-chat-muted);
}
.gemina-chat__intro-line { margin: 0; }
.gemina-chat__msg--greeting {
  display: flex;
  flex-direction: column;
  gap: 6px;
  white-space: normal;
}
.gemina-chat__greeting-line { margin: 0; }
.gemina-chat__typing {
  align-self: flex-start;
  display: flex;
  align-items: center;
  gap: 5px;
  color: var(--gemina-chat-muted);
  font-size: 12px;
  padding: 0 4px;
}
.gemina-chat__typing-dots {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.gemina-chat__typing-dots span {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.25;
  animation: gemina-chat-thinking 1.2s infinite ease-in-out;
}
/* Unseen and out of reach until the greeting is complete; its space is kept. */
.gemina-chat__suggestions--waiting { visibility: hidden; }
/* A greeting message still to come: its place kept, unseen. */
.gemina-chat__msg--coming { visibility: hidden; position: relative; }
/* The greeting's "typing": the dots in a small assistant bubble, as a person's would
   show, at the top corner of the place the next message will fill. */
.gemina-chat__msg--coming > .gemina-chat__typing--greeting {
  visibility: visible;
  position: absolute;
  top: 0;
  left: 0;
}
.gemina-chat__typing--greeting {
  padding: 12px 14px;
  border-radius: var(--gemina-chat-radius);
  background: var(--gemina-chat-assistant-bg);
}
.gemina-chat__typing--greeting .gemina-chat__typing-dots { gap: 4px; }
.gemina-chat__typing--greeting .gemina-chat__typing-dots span { width: 6px; height: 6px; }
.gemina-chat__typing-dots span:nth-child(2) { animation-delay: 0.2s; }
.gemina-chat__typing-dots span:nth-child(3) { animation-delay: 0.4s; }
@keyframes gemina-chat-thinking {
  0%, 60%, 100% { opacity: 0.25; transform: translateY(0); }
  30% { opacity: 1; transform: translateY(-2px); }
}
@media (prefers-reduced-motion: reduce) {
  .gemina-chat__typing-dots span { animation: none; opacity: 0.6; }
}
.gemina-chat__composer {
  display: flex;
  gap: 8px;
  padding: 10px;
  border-top: 1px solid var(--gemina-chat-border);
}
.gemina-chat__input {
  flex: 1;
  resize: none;
  font: inherit;
  color: inherit;
  background: transparent;
  border: 1px solid var(--gemina-chat-border);
  border-radius: var(--gemina-chat-radius);
  padding: 8px 10px;
  min-height: 38px;
}
/* One line, cut with an ellipsis: a long placeholder in a narrow box would
   wrap onto a second line the one-row box does not show. */
.gemina-chat__input::placeholder {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.gemina-chat__input:focus {
  outline: 2px solid var(--gemina-chat-accent);
  outline-offset: -1px;
}
.gemina-chat__send {
  font: inherit;
  align-self: flex-end;
  border: none;
  border-radius: var(--gemina-chat-radius);
  background: var(--gemina-chat-accent);
  color: var(--gemina-chat-accent-fg);
  padding: 8px 16px;
  cursor: pointer;
}
.gemina-chat__send:disabled { opacity: 0.5; cursor: default; }
.gemina-chat__suggestions { display: flex; flex-wrap: wrap; gap: 8px; padding: 10px; }
.gemina-chat__suggestion {
  font: inherit; color: inherit; text-align: start; white-space: normal;
  border: 1px solid var(--gemina-chat-border); border-radius: var(--gemina-chat-radius);
  background: transparent; padding: 8px 12px; min-height: 40px; cursor: pointer;
}
.gemina-chat__suggestion:focus-visible { outline: 2px solid var(--gemina-chat-accent); outline-offset: 2px; }
.gemina-chat__suggestion:disabled { opacity: 0.5; cursor: default; }
`;

const STYLE_ATTR = 'data-gemina-chat';

/**
 * Inject the widget stylesheet once per document (idempotent across
 * instances; intentionally not removed on unmount so sibling instances and
 * quick remounts never flash unstyled).
 */
function ensureStylesInjected(): void {
  if (typeof document === 'undefined') {
    return;
  }
  if (document.head.querySelector(`style[${STYLE_ATTR}]`) !== null) {
    return;
  }
  const style = document.createElement('style');
  style.setAttribute(STYLE_ATTR, VERSION);
  style.textContent = CHAT_CSS;
  document.head.appendChild(style);
}

export interface GeminaChatAnswerProps {
  /**
   * The answer text: `answer` of a chat response, or `content` of a
   * transcript message.
   */
  text: string;
  /**
   * The `answerFormat` that came with the text. Drawn as markdown only when
   * this is `"markdown"`; anything else (`"plain"`, `null`, a missing value, a
   * format this version does not know) is shown as it is.
   */
  format?: string | null;
  /**
   * Text direction (default `"auto"`: each paragraph, list and table finds
   * its own). `"ltr"` or `"rtl"` holds for the whole answer.
   */
  dir?: GeminaChatDirection;
  /** Extra class name(s) for the root element. */
  className?: string;
}

/**
 * One chat answer, drawn the way `<GeminaChat>` draws it: for a page that
 * shows answers outside the widget, such as a saved conversation read back
 * from `GET /v1/chat/sessions/{id}`.
 *
 * ```tsx
 * <GeminaChatAnswer text={message.content} format={message.answerFormat} />
 * ```
 *
 * The same rules hold as in the widget: a markdown answer draws no image, no
 * link and no HTML, whatever its text holds. Colours follow the host page's
 * text colour unless the `--gemina-chat-*` variables are set around it.
 */
export function GeminaChatAnswer(props: GeminaChatAnswerProps): React.JSX.Element {
  const { text, format, dir = 'auto', className } = props;
  // Before the first paint, so a table is never seen unstyled. Not run on the
  // server: the stylesheet is injected in the browser only, as in <GeminaChat>.
  useInsertionEffect(ensureStylesInjected, []);
  const markdown = format === MARKDOWN_ANSWER;
  return (
    <div
      className={
        'gemina-chat-answer' +
        (markdown ? '' : ' gemina-chat-answer--plain') +
        (className ? ` ${className}` : '')
      }
      dir={dir}
    >
      {markdown ? <MarkdownAnswer text={text} ownDirection={dir === 'auto'} /> : text}
    </div>
  );
}

/** The non-blank lines of a plain-text prop (intro, greeting): one paragraph each. */
function paragraphs(text: string): string[] {
  return text.split('\n').filter((line) => line.trim().length > 0);
}

/**
 * Embeddable Gemina Document Intelligence chat.
 *
 * ```tsx
 * <GeminaChat
 *   tokenManager={tokenManager}
 *   onCitationClick={(documentId) => openDocument(documentId)}
 * />
 * ```
 */
export function GeminaChat(props: GeminaChatProps): React.JSX.Element {
  const {
    tokenManager,
    baseUrl,
    endUserId,
    theme = 'auto',
    dir = 'auto',
    placeholder = 'Ask about your documents…',
    answerFormat = MARKDOWN_ANSWER,
    title,
    intro,
    greeting,
    onCitationClick,
    suggestedQuestions,
    suggestedQuestionsShown = 'always',
    onRequestStarted,
    onAnswer,
    onRequestFailed,
    className,
  } = props;

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  // A new conversation counts up, so the greeting is typed again.
  const [conversation, setConversation] = useState(0);
  // "New chat" from the keyboard: focus the text box after the reset is drawn,
  // not before, or the page scrolls to where the old text box was.
  const focusAfterResetRef = useRef(false);
  useEffect(() => {
    if (focusAfterResetRef.current) {
      focusAfterResetRef.current = false;
      inputRef.current?.focus();
    }
  }, [conversation]);
  const greetings = greetingMessages(greeting);
  const typed = useTypedGreeting(greetings, conversation, messages.length > 0 || draft.length > 0);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const nextIdRef = useRef(0);
  const mountedRef = useRef(false);
  const logRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  // The conversation id (server-issued) that gives the chat memory across
  // turns. Held in a ref, not state: it changes per turn but must never
  // trigger a re-render, and the send flow reads its latest value directly.
  // Distinct from the auth session TOKEN the token manager holds.
  const sessionIdRef = useRef<string | undefined>(undefined);
  // Set once the API has refused `answerFormat` as a field it does not know
  // (an API before 1.19.0). Tied to the API behind `baseUrl`.
  const formatUnknownRef = useRef(false);
  useEffect(() => {
    formatUnknownRef.current = false;
  }, [baseUrl]);

  useEffect(() => {
    mountedRef.current = true;
    ensureStylesInjected();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Keep the newest message in view. An empty conversation shows its start
  // instead: a greeting taller than the log is read from its first line.
  useEffect(() => {
    const log = logRef.current;
    if (log !== null) {
      log.scrollTop = messages.length === 0 ? 0 : log.scrollHeight;
    }
  }, [messages, busy]);

  const appendMessage = useCallback((message: ChatMessageInput) => {
    const id = nextIdRef.current++;
    setMessages((prev) => [...prev, { ...message, id }]);
  }, []);

  const chatOnce = useCallback(
    async (token: string, message: string): Promise<ChatQueryOutDTO> => {
      const client = GeminaClient.withSessionToken(token, baseUrl);
      const sessionId = sessionIdRef.current;
      const ask = (withFormat: boolean): Promise<ChatQueryOutDTO> =>
        client.chat.chatQuery({
          // Thread the conversation id when we have one so follow-ups resolve
          // referents ("what about the total?"); omit it to start a new one.
          // Plain is the API's default, so it is not sent: the request stays
          // the one every API version accepts.
          chatQueryInDTO: {
            message,
            endUserId,
            ...(withFormat ? { answerFormat: MARKDOWN_ANSWER } : {}),
            ...(sessionId ? { sessionId } : {}),
          },
        });
      const askForMarkdown = answerFormat === MARKDOWN_ANSWER && !formatUnknownRef.current;
      try {
        return await ask(askForMarkdown);
      } catch (error) {
        // An API before 1.19.0 refuses a field it does not know, before
        // anything runs. Ask again the way every version accepts and stop
        // sending the field: the answers are plain, as they were.
        if (!askForMarkdown || !(await refusedUnknownField(error, 'answerFormat'))) {
          throw error;
        }
        formatUnknownRef.current = true;
        return await ask(false);
      }
    },
    [baseUrl, endUserId, answerFormat],
  );

  /** One turn, with the mandated 401-invalidate-retry-once behavior. */
  const queryWithRetry = useCallback(
    async (message: string): Promise<ChatQueryOutDTO> => {
      const token = await tokenManager.getToken();
      try {
        return await chatOnce(token, message);
      } catch (error) {
        if (httpStatus(error) !== 401) {
          throw error;
        }
        // Token likely expired mid-session: drop it, re-mint via the
        // tenant backend, retry exactly once. A second 401 propagates.
        tokenManager.invalidate();
        const freshToken = await tokenManager.getToken();
        return await chatOnce(freshToken, message);
      }
    },
    [tokenManager, chatOnce],
  );

  const performSend = useCallback(
    async (text: string) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      try {
        onRequestStarted?.();
        let result: ChatQueryOutDTO;
        try {
          const hadSession = sessionIdRef.current !== undefined;
          try {
            result = await queryWithRetry(text);
          } catch (error) {
            // A missing conversation gets one fresh-session retry.
            if (hadSession && httpStatus(error) === 404) {
              sessionIdRef.current = undefined;
              result = await queryWithRetry(text);
            } else {
              throw error;
            }
          }
        } catch (error) {
          if (!mountedRef.current) return;
          const info = await readChatError(error);
          if (!mountedRef.current) return;
          appendMessage(describeChatError(info, text));
          onRequestFailed?.(error);
          return;
        }
        if (!mountedRef.current) return;
        sessionIdRef.current = result.sessionId ?? sessionIdRef.current;
        appendMessage({
          role: 'assistant', text: result.answer,
          // Only what the server says, never what was asked: small talk and an
          // API before 1.19.0 answer in plain text, where * and _ are data.
          format: result.answerFormat === MARKDOWN_ANSWER ? MARKDOWN_ANSWER : PLAIN_ANSWER,
          citations: normalizeCitations(result.citations),
          confident: result.confident !== false,
        });
        // Consumer callbacks are outside the request-error catch. A consumer
        // defect must never label an already-delivered answer as a failed turn.
        onAnswer?.(result);
      } finally {
        busyRef.current = false;
        if (mountedRef.current) setBusy(false);
      }
    },
    [queryWithRetry, appendMessage, onRequestStarted, onAnswer, onRequestFailed],
  );

  /**
   * Reset to a brand-new conversation: clear the transcript and forget the
   * session id so the next message starts fresh. The old session is deleted
   * server-side best-effort — the local reset is authoritative, and a failed
   * delete just leaves the session to lapse on its idle TTL.
   */
  const startNewChat = useCallback(() => {
    if (busy) {
      return;
    }
    const staleSession = sessionIdRef.current;
    sessionIdRef.current = undefined;
    setMessages([]);
    setDraft('');
    setConversation((count) => count + 1);
    if (staleSession !== undefined) {
      void (async () => {
        try {
          const token = await tokenManager.getToken();
          await GeminaClient.withSessionToken(token, baseUrl).chat.deleteChatSession({
            sessionId: staleSession,
          });
        } catch {
          // Unreachable/expired session: nothing to clean up client-side.
        }
      })();
    }
  }, [busy, tokenManager, baseUrl]);

  // Sends one message; false when nothing was sent (empty, or a reply is on its way).
  const sendText = useCallback((value: string): boolean => {
    const text = value.trim();
    if (text.length === 0 || busyRef.current) {
      return false;
    }
    appendMessage({ role: 'user', text });
    void performSend(text);
    return true;
  }, [appendMessage, performSend]);

  // Only the draft's own send empties the box: a suggested question leaves an unsent draft as it is.
  const submitDraft = useCallback(() => {
    if (sendText(draft)) {
      setDraft('');
    }
  }, [draft, sendText]);

  const retryMessage = useCallback(
    (failed: ErrorMessage) => {
      if (busyRef.current || failed.retryText === undefined) {
        return;
      }
      const text = failed.retryText;
      // Replace the error entry; the original user bubble is still there.
      setMessages((prev) => prev.filter((message) => message.id !== failed.id));
      void performSend(text);
    },
    [performSend],
  );

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        // A held key repeats: only a fresh press sends. Else an Enter held down on a
        // suggested question (focus then moves here) would send the draft too.
        if (!event.repeat) {
          submitDraft();
        }
      }
    },
    [submitDraft],
  );

  const handleSubmit = useCallback(
    (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      submitDraft();
    },
    [submitDraft],
  );

  // dir="auto": follow the user's latest message (Hebrew → RTL); individual
  // bubbles additionally resolve their own direction via dir="auto".
  let effectiveDir: 'ltr' | 'rtl';
  if (dir === 'auto') {
    let lastUserText = '';
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message !== undefined && message.role === 'user') {
        lastUserText = message.text;
        break;
      }
    }
    effectiveDir = HEBREW_RE.test(lastUserText) ? 'rtl' : 'ltr';
  } else {
    effectiveDir = dir;
  }
  const bubbleDir = dir === 'auto' ? 'auto' : undefined;

  const rootClassName = [
    'gemina-chat',
    `gemina-chat--${theme}`,
    effectiveDir === 'rtl' ? 'gemina-chat--rtl' : '',
    className ?? '',
  ]
    .filter((part) => part.length > 0)
    .join(' ');

  return (
    <div className={rootClassName} dir={effectiveDir}>
      {(title !== undefined || messages.length > 0) && (
        <div className="gemina-chat__header">
          {title !== undefined && (
            <div className="gemina-chat__title" dir={bubbleDir}>
              {title}
            </div>
          )}
          {messages.length > 0 && (
            <button
              type="button"
              className="gemina-chat__newchat"
              onClick={(event) => {
                // The button leaves with the messages. From the keyboard (a click
                // with no pointer count) focus goes on to the text box, once the
                // new conversation is drawn; a tap leaves it, so no keyboard opens.
                focusAfterResetRef.current = event.detail === 0;
                startNewChat();
              }}
              disabled={busy}
            >
              New chat
            </button>
          )}
        </div>
      )}
      <div
        ref={logRef}
        role="log"
        aria-live="polite"
        aria-busy={busy}
        aria-label="Chat messages"
        className="gemina-chat__log"
      >
        {greetings.map((message, at) => {
          // A message still to come holds its place, unseen and unread, with the
          // "typing" dots in the next one's: nothing below moves as they arrive.
          // Arrived, it is a new node (its own key), so the log announces it once.
          // Keyed by conversation too: a new one's greeting is announced again.
          const arrived = at < typed.shown;
          return (
            <div
              key={`${conversation}:${at}:${arrived ? 'arrived' : 'coming'}`}
              className={`gemina-chat__msg gemina-chat__msg--assistant gemina-chat__msg--greeting${arrived ? '' : ' gemina-chat__msg--coming'}`}
              dir={bubbleDir}
              aria-hidden={arrived ? undefined : true}
              // Inline as well as in the stylesheet: a server-rendered page shows none of it before the styles load.
              style={arrived ? undefined : { visibility: 'hidden' }}
            >
              {at === typed.shown && (
                <div className="gemina-chat__typing gemina-chat__typing--greeting" style={{ visibility: 'visible' }}>
                  <span className="gemina-chat__typing-dots">
                    <span />
                    <span />
                    <span />
                  </span>
                </div>
              )}
              {/* Each paragraph finds its own direction, as an answer's do: an English line and a Hebrew one. */}
              {paragraphs(message).map((line, index) => (
                <p key={index} className="gemina-chat__greeting-line" dir={bubbleDir}>
                  {line}
                </p>
              ))}
            </div>
          );
        })}
        {messages.length === 0 && intro !== undefined && (
          <div className="gemina-chat__intro" dir={bubbleDir}>
            {paragraphs(intro).map((line, index) => (
                <p key={index} className="gemina-chat__intro-line">
                  {line}
                </p>
              ))}
          </div>
        )}
        {messages.map((message) => {
          if (message.role === 'user') {
            return (
              <div
                key={message.id}
                className="gemina-chat__msg gemina-chat__msg--user"
                dir={bubbleDir}
              >
                {message.text}
              </div>
            );
          }
          if (message.role === 'assistant') {
            const lowConfidence = !message.confident;
            const markdown = message.format === MARKDOWN_ANSWER;
            return (
              <div
                key={message.id}
                className={
                  'gemina-chat__msg gemina-chat__msg--assistant' +
                  (markdown ? ' gemina-chat__msg--markdown' : '') +
                  (lowConfidence ? ' gemina-chat__msg--low-confidence' : '')
                }
                dir={bubbleDir}
              >
                {markdown ? (
                  <MarkdownAnswer text={message.text} ownDirection={dir === 'auto'} />
                ) : (
                  message.text
                )}
                {lowConfidence && (
                  <div className="gemina-chat__low-confidence-note">
                    Low confidence — please verify against the cited documents.
                  </div>
                )}
                {message.citations.length > 0 && (
                  <div className="gemina-chat__citations">
                    {message.citations.map((documentId, index) => (
                      <button
                        key={`${documentId}-${index}`}
                        type="button"
                        className="gemina-chat__citation"
                        title={`Open document ${documentId}`}
                        onClick={() => onCitationClick?.(documentId)}
                      >
                        {documentId}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          }
          return (
            <div
              key={message.id}
              role="alert"
              className="gemina-chat__msg gemina-chat__msg--error"
            >
              {message.text}
              {message.retryText !== undefined && (
                <button
                  type="button"
                  className="gemina-chat__retry"
                  onClick={() => retryMessage(message)}
                >
                  Retry
                </button>
              )}
            </div>
          );
        })}
        {busy && (
          // The label alone is what the aria-live log announces; the dots are
          // decoration (aria-hidden), and prefers-reduced-motion freezes them.
          <div className="gemina-chat__typing">
            Thinking
            <span className="gemina-chat__typing-dots" aria-hidden="true">
              <span />
              <span />
              <span />
            </span>
          </div>
        )}
      </div>
      {suggestedQuestions && suggestedQuestions.some((q) => q.trim())
        && (suggestedQuestionsShown === 'always' || messages.length === 0) && (
        // While the greeting is typed the row holds its place, unseen: nothing
        // moves under a finger reaching for the text box when it appears.
        <div
          className={`gemina-chat__suggestions${typed.typing ? ' gemina-chat__suggestions--waiting' : ''}`}
          role="group"
          aria-label="Suggested questions"
          aria-hidden={typed.typing ? true : undefined}
          style={typed.typing ? { visibility: 'hidden' } : undefined}
        >
          {Array.from(new Set(suggestedQuestions.map((q) => q.trim()).filter(Boolean))).map((question) => (
            <button key={question} type="button" className="gemina-chat__suggestion"
              disabled={busy} onClick={(event) => {
                // From the keyboard (a click with no pointer count), focus goes on
                // to the text box: the button is disabled, or gone ("atStart"), as
                // the question is sent. A tap leaves it, so no keyboard opens.
                if (sendText(question) && event.detail === 0) {
                  inputRef.current?.focus();
                }
              }}>{question}</button>
          ))}
        </div>
      )}
      <form className="gemina-chat__composer" onSubmit={handleSubmit}>
        <textarea
          ref={inputRef}
          className="gemina-chat__input"
          aria-label="Chat message"
          rows={1}
          value={draft}
          placeholder={placeholder}
          dir={bubbleDir}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={handleKeyDown}
        />
        <button
          type="submit"
          className="gemina-chat__send"
          aria-label="Send message"
          disabled={busy || draft.trim().length === 0}
        >
          Send
        </button>
      </form>
    </div>
  );
}
