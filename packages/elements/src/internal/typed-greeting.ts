// The greeting as a person would send it: one message after another, each
// after a short "typing" pause that grows with its length.
import { useEffect, useState } from 'react';

// The pause before a message: a base, a little per character, a ceiling. A
// two-message greeting of about 180 characters takes under two seconds.
const TYPING_BASE_MS = 250;
const TYPING_PER_CHAR_MS = 8;
const TYPING_MAX_MS = 1000;

/** How long "typing" shows before `text` appears. */
export function typingDelay(text: string): number {
  return Math.min(TYPING_BASE_MS + TYPING_PER_CHAR_MS * text.length, TYPING_MAX_MS);
}

/** The greeting prop as its messages: a string is one message; blank ones are dropped. */
export function greetingMessages(greeting: string | readonly string[] | undefined): string[] {
  if (greeting === undefined) {
    return [];
  }
  const all = typeof greeting === 'string' ? [greeting] : greeting;
  return all.filter((message) => message.trim().length > 0);
}

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

/** The user's reduced-motion preference, followed as it changes; false until mounted. */
function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  // Read after mounting, never while rendering: a server-rendered page has no
  // window, and its first render must match the browser's.
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') {
      return undefined;
    }
    const query = window.matchMedia(REDUCED_MOTION_QUERY);
    setReduced(query.matches);
    const onChange = (event: MediaQueryListEvent) => setReduced(event.matches);
    // Safari before 14 has only the older addListener/removeListener.
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', onChange);
      return () => query.removeEventListener('change', onChange);
    }
    query.addListener(onChange);
    return () => query.removeListener(onChange);
  }, []);
  return reduced;
}

/**
 * How many of `messages` are shown, and whether the next is being "typed".
 * They start again when `restartKey` changes (a new conversation). `showAll`
 * shows every one at once, for good: the user has begun (typed or sent). So
 * does a preference for reduced motion.
 */
export function useTypedGreeting(
  messages: readonly string[],
  restartKey: number,
  showAll: boolean,
): { shown: number; typing: boolean } {
  const total = messages.length;
  // `begun`: the user has typed or sent in this conversation; from then on the
  // greeting is whole, even if the host adds a message to it later.
  const [state, setState] = useState({ key: restartKey, shown: 0, begun: false });
  const reducedMotion = useReducedMotion();

  // Settled while rendering, not in an effect, so a new conversation never
  // draws the last one's greeting for a frame before the dots.
  let { key, shown, begun } = state;
  if (key !== restartKey) {
    key = restartKey;
    shown = 0;
    begun = false;
  }
  begun = begun || showAll;
  // A greeting the host shortened: a message it adds later is typed, not shown at once.
  shown = Math.min(shown, total);
  // Shown at once is shown for good: turning reduced motion off later does not
  // take a message back.
  if ((begun || reducedMotion) && shown < total) {
    shown = total;
  }
  if (key !== state.key || shown !== state.shown || begun !== state.begun) {
    setState({ key, shown, begun });
  }

  const next = shown >= total ? undefined : messages[shown];
  useEffect(() => {
    if (next === undefined) {
      return undefined;
    }
    const timer = setTimeout(
      () => setState((current) => ({ ...current, shown: current.shown + 1 })),
      typingDelay(next),
    );
    return () => clearTimeout(timer);
  }, [next, shown]);

  return { shown, typing: shown < total };
}
