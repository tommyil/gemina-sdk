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

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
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
  const [shown, setShown] = useState(() => (prefersReducedMotion() ? total : 0));

  useEffect(() => {
    setShown(prefersReducedMotion() ? total : 0);
  }, [restartKey, total]);

  useEffect(() => {
    if (showAll) {
      setShown(total);
    }
  }, [showAll, total]);

  const next = messages[shown];
  useEffect(() => {
    if (showAll || next === undefined) {
      return undefined;
    }
    const timer = setTimeout(() => setShown((count) => count + 1), typingDelay(next));
    return () => clearTimeout(timer);
  }, [next, shown, showAll]);

  const visible = showAll ? total : Math.min(shown, total);
  return { shown: visible, typing: visible < total };
}
