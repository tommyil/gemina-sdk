import type { FetchAPI } from '../src';

/** One request as the scripted fetch received it. */
export interface SentRequest {
  url: URL;
  method?: string;
  headers: Headers;
  /** The body as sent, when the request has one. */
  body: string | undefined;
}

/**
 * A fetch for a client's `fetchApi` option that records each request in
 * `sent` and answers 200 with the next JSON body. Nothing reaches the network.
 */
export function fetchAnswering(bodies: string[], sent: SentRequest[]): FetchAPI {
  const queue = [...bodies];
  return async (url, init) => {
    sent.push({
      url: new URL(String(url)),
      method: init?.method,
      headers: new Headers(init?.headers),
      body: init?.body == null ? undefined : String(init.body),
    });
    return new Response(queue.shift(), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
}
