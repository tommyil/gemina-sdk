/**
 * Draws a chat answer that the server says is markdown.
 *
 * An answer quotes third-party documents, so nothing in it decides what the
 * host page draws. The parser reads raw HTML as text, and every element it
 * builds passes `createChosenElement`, which draws only the tags and
 * attributes listed here: no image (the page never fetches an address an
 * answer names), no link, no id, no class, no form control. Anything else is
 * drawn as its words alone.
 */
import { cloneElement, createElement, isValidElement, memo, useMemo } from 'react';
import type * as React from 'react';
import { compiler } from 'markdown-to-jsx';

const TABLE_REGION_CLASS = 'gemina-chat__md-table';
const TABLE_REGION_LABEL = 'Table';

/** Parser tag -> the tag drawn. Headings stay small: an answer is not a page. */
const DRAWN_TAG: Readonly<Record<string, string>> = {
  div: 'div',
  p: 'p',
  strong: 'strong',
  b: 'strong',
  em: 'em',
  i: 'em',
  del: 'del',
  s: 'del',
  code: 'code',
  pre: 'pre',
  ul: 'ul',
  ol: 'ol',
  li: 'li',
  table: 'table',
  thead: 'thead',
  tbody: 'tbody',
  tr: 'tr',
  th: 'th',
  td: 'td',
  h1: 'h3',
  h2: 'h3',
  h3: 'h3',
  h4: 'h4',
  h5: 'h4',
  h6: 'h4',
  blockquote: 'blockquote',
  hr: 'hr',
  br: 'br',
  sup: 'sup',
  sub: 'sub',
};

/**
 * Blocks that find their own direction, so a Hebrew paragraph and an English
 * one in the same answer each read the right way. A list and a table decide
 * once for all their items and cells: bullets and columns stay on one side.
 * (A table's direction is set on the region around it, which also places the
 * table on its starting side.)
 */
const OWN_DIRECTION = new Set(['p', 'ul', 'ol', 'h3', 'h4', 'blockquote']);
/**
 * A list item and a quote hold paragraphs and headings of their own (a list
 * written with blank lines between its items; every quote). Those take the
 * direction of the list or the quote: with one of their own they would hide
 * their text from it, and a Hebrew list would keep its numbers on the left.
 * A list inside an item stays a list of its own.
 */
const HOLDS_BLOCKS = new Set(['li', 'blockquote']);
const TAKES_ITS_HOLDERS_DIRECTION = new Set(['p', 'h3', 'h4']);

function withoutOwnDirection(child: React.ReactNode): React.ReactNode {
  if (Array.isArray(child)) {
    // The parser hands an element's children over as one list.
    return child.map(withoutOwnDirection);
  }
  if (
    isValidElement<{ dir?: string }>(child) &&
    typeof child.type === 'string' &&
    TAKES_ITS_HOLDERS_DIRECTION.has(child.type) &&
    child.props.dir !== undefined
  ) {
    return cloneElement(child, { dir: undefined });
  }
  return child;
}
/**
 * A marked run stands apart from the sentence around it and reads by its own
 * first letter, or left to right when it holds none. Without this a Hebrew
 * sentence shows the bold amount "1 200" as "200 1".
 *
 * Done in CSS and not with `dir="auto"` or `<bdi>`: the block around the run
 * finds its own direction from its text, and that search skips an element
 * with a `dir` and every `<bdi>`. A paragraph that opens with a bold Hebrew
 * word would turn left to right, and a Hebrew table would change sides.
 */
const APART_FROM_ITS_SENTENCE = new Set(['strong', 'em', 'del']);
const READS_BY_ITS_OWN_LETTERS = { unicodeBidi: 'plaintext' } as const;
/**
 * Markdown's column alignment, as the side of the reading direction: a column
 * of numbers marked "right" ends up on the left in a Hebrew table.
 */
const CELL_ALIGNMENT: Readonly<Record<string, string>> = {
  left: 'start',
  right: 'end',
  center: 'center',
};
const UNCHECKED_BOX = '☐';
const CHECKED_BOX = '☑';

type ParserProps = Record<string, unknown> | null | undefined;

function chosenProps(tag: string, props: ParserProps, ownDirection: boolean): Record<string, unknown> {
  const chosen: Record<string, unknown> = {};
  if (props?.key !== undefined && props.key !== null) {
    chosen.key = props.key;
  }
  if (tag === 'pre' || tag === 'code') {
    // Code reads left to right whatever is around it. On inline code this
    // also keeps it apart from a Hebrew sentence: "+972 54 123 4567" keeps
    // its groups in order.
    chosen.dir = 'ltr';
  } else if (ownDirection && OWN_DIRECTION.has(tag)) {
    chosen.dir = 'auto';
  }
  if (APART_FROM_ITS_SENTENCE.has(tag)) {
    chosen.style = READS_BY_ITS_OWN_LETTERS;
  }
  if (tag === 'th' || tag === 'td') {
    const align = (props?.style as { textAlign?: unknown } | undefined)?.textAlign;
    const side = typeof align === 'string' ? CELL_ALIGNMENT[align] : undefined;
    if (side !== undefined) {
      chosen.style = { textAlign: side };
    }
  }
  if (tag === 'ol' && typeof props?.start === 'number') {
    chosen.start = props.start;
  }
  return chosen;
}

/** What stands in for an element that is not drawn: its words, in a span. */
function wordsOnly(tag: unknown, props: ParserProps, children: React.ReactNode[]): React.ReactNode {
  const key = props?.key !== undefined && props.key !== null ? { key: props.key as React.Key } : {};
  if (tag === 'img') {
    return createElement('span', key, typeof props?.alt === 'string' ? props.alt : '');
  }
  if (tag === 'input') {
    return createElement('span', key, props?.checked === true ? CHECKED_BOX : UNCHECKED_BOX);
  }
  return createElement('span', key, ...children);
}

type CreateChosenElement = (
  tag: unknown,
  props: ParserProps,
  ...children: React.ReactNode[]
) => React.ReactNode;

function chosenElementCreator(ownDirection: boolean): CreateChosenElement {
  return (tag, props, ...children) => {
    const drawn = typeof tag === 'string' ? DRAWN_TAG[tag] : undefined;
    if (drawn === undefined) {
      return wordsOnly(tag, props, children);
    }
    const chosen = chosenProps(drawn, props, ownDirection);
    if (drawn === 'th' || drawn === 'td') {
      // What a cell holds reads by its own letters too: "1 200" and
      // "1 200 ILS" keep their order in a Hebrew table. The cell itself keeps
      // the table's direction, so the column stays on its side.
      return createElement(
        drawn,
        chosen,
        createElement('span', { style: READS_BY_ITS_OWN_LETTERS }, ...children),
      );
    }
    const held = HOLDS_BLOCKS.has(drawn) ? children.map(withoutOwnDirection) : children;
    const element = createElement(drawn, chosen, ...held);
    if (drawn !== 'table') {
      return element;
    }
    // A wide table scrolls inside the bubble; the region takes keyboard focus
    // so it can be scrolled without a pointer.
    return createElement(
      'div',
      {
        key: element.key ?? undefined,
        className: TABLE_REGION_CLASS,
        tabIndex: 0,
        role: 'region',
        'aria-label': TABLE_REGION_LABEL,
        ...(ownDirection ? { dir: 'auto' } : {}),
      },
      element,
    );
  };
}

type ParserOptions = Parameters<typeof compiler>[1];

function parserOptions(ownDirection: boolean): ParserOptions {
  return {
    disableParsingRawHTML: true,
    disableAutoLink: true,
    // An answer has no front matter. With detection on, "---" on the first
    // line swallows everything down to the next "---".
    disableFrontmatter: true,
    forceBlock: true,
    forceWrapper: true,
    wrapper: 'div',
    createElement: chosenElementCreator(ownDirection),
  } as ParserOptions;
}

const OWN_DIRECTION_OPTIONS = parserOptions(true);
const GIVEN_DIRECTION_OPTIONS = parserOptions(false);

/**
 * The most table cells one answer may ask for. The parser pads every row of a
 * table to its header's width, so about 1,500 characters can ask for 65,536
 * cells and hold the host page for seconds. A real answer's table is some
 * hundreds of cells.
 */
const MOST_TABLE_CELLS = 5000;
const COLUMN_BAR = '|';
/** Every character a parser may end a line at. A line it does not end there only makes the count larger. */
const ANY_LINE_END = /\r\n|[\n\r\u000b\u000c\u0085\u2028\u2029]/;

/**
 * No table in `text` can have more cells than this: every line, as wide as
 * the line with the most bars. Zero when no line has a bar, and so no table.
 *
 * It is a ceiling and makes no guess at what the parser reads as a row: a
 * blank line counts, whatever kind of space it holds, and so does an escaped
 * bar.
 */
function tableCellsAtMost(text: string): number {
  const lines = text.split(ANY_LINE_END);
  let mostBars = 0;
  for (const line of lines) {
    mostBars = Math.max(mostBars, line.split(COLUMN_BAR).length - 1);
  }
  return mostBars === 0 ? 0 : lines.length * (mostBars + 1);
}

function parse(text: string, ownDirection: boolean): React.ReactNode | undefined {
  if (tableCellsAtMost(text) > MOST_TABLE_CELLS) {
    console.warn(
      `[gemina-chat] A markdown answer could hold a table of more than ${MOST_TABLE_CELLS} cells and is shown as plain text.`,
    );
    return undefined;
  }
  try {
    return compiler(text, ownDirection ? OWN_DIRECTION_OPTIONS : GIVEN_DIRECTION_OPTIONS);
  } catch (error) {
    // Last resort, around third-party parsing: a parser defect must not take
    // the host page's React tree down with it. The answer is shown as plain
    // text instead. The text itself is never logged.
    console.warn(
      '[gemina-chat] A markdown answer could not be parsed and is shown as plain text:',
      error instanceof Error ? error.name : typeof error,
    );
    return undefined;
  }
}

export interface MarkdownAnswerProps {
  /** The answer, as markdown. */
  text: string;
  /**
   * Whether each block finds its own direction from its text. False when the
   * host fixed the widget's direction: its choice holds for every block.
   */
  ownDirection: boolean;
}

export const MarkdownAnswer = memo(function MarkdownAnswer({ text, ownDirection }: MarkdownAnswerProps) {
  const parsed = useMemo(() => parse(text, ownDirection), [text, ownDirection]);
  if (parsed === undefined) {
    return <div className="gemina-chat__md-plain">{text}</div>;
  }
  return <div className="gemina-chat__md">{parsed}</div>;
});
