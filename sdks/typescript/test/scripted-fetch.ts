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
 * A request beyond the scripted bodies is recorded too, and the fetch throws
 * an error that names it.
 */
export function fetchAnswering(bodies: string[], sent: SentRequest[]): FetchAPI {
  const queue = [...bodies];
  return async (url, init) => {
    const request: SentRequest = {
      url: new URL(String(url)),
      method: init?.method,
      headers: new Headers(init?.headers),
      body: init?.body == null ? undefined : String(init.body),
    };
    sent.push(request);
    const body = queue.shift();
    if (body === undefined) {
      throw new Error(
        `unexpected request ${request.method} ${request.url.pathname}: ` +
          `all ${bodies.length} scripted replies were already used`,
      );
    }
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
}
