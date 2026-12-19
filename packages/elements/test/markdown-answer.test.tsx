/**
 * <MarkdownAnswer>: what a markdown answer may put in the host page.
 *
 * An answer quotes third-party documents, so the tests assert on the DOM that
 * is drawn, not on the options passed to the parser.
 */
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarkdownAnswer } from '../src/internal/markdown-answer';

afterEach(cleanup);

function draw(text: string, ownDirection = true): HTMLElement {
  return render(<MarkdownAnswer text={text} ownDirection={ownDirection} />).container;
}

const DRAWN_TAGS = new Set([
  'div', 'p', 'strong', 'em', 'del', 'code', 'pre', 'ul', 'ol', 'li', 'table', 'thead', 'tbody',
  'tr', 'th', 'td', 'h3', 'h4', 'blockquote', 'hr', 'br', 'sup', 'sub', 'span',
]);
const DRAWN_ATTRIBUTES = new Set(['class', 'dir', 'style', 'start', 'tabindex', 'role', 'aria-label']);

/** Every element and attribute under `root` is one the widget chose to draw. */
function expectOnlyChosenMarkup(root: HTMLElement): void {
  for (const element of Array.from(root.querySelectorAll('*'))) {
    expect(DRAWN_TAGS.has(element.tagName.toLowerCase()), `<${element.tagName.toLowerCase()}>`).toBe(true);
    for (const attribute of Array.from(element.attributes)) {
      expect(DRAWN_ATTRIBUTES.has(attribute.name), `${element.tagName.toLowerCase()}[${attribute.name}]`).toBe(true);
      if (attribute.name === 'class') {
        expect(attribute.value).toMatch(/^gemina-chat__md(-[a-z]+)?$/);
      }
      if (attribute.name === 'style') {
        expect(attribute.value).toMatch(/^(text-align: (start|end|center)|unicode-bidi: plaintext);?$/);
      }
    }
  }
}

/**
 * A block with `dir="auto"` finds its direction from its text, and skips an
 * element that has a `dir` and every `<bdi>`. Only code may be skipped: it is
 * left to right by itself.
 */
function expectNothingHiddenFromDirectionSearch(root: HTMLElement): void {
  expect(root.querySelector('bdi')).toBeNull();
  for (const skipped of Array.from(root.querySelectorAll('[dir="auto"] [dir]'))) {
    const tag = skipped.tagName.toLowerCase();
    const isBlockOfItsOwn = ['p', 'ul', 'ol', 'h3', 'h4', 'blockquote', 'div'].includes(tag);
    expect(isBlockOfItsOwn || tag === 'code' || tag === 'pre', `<${tag} dir>`).toBe(true);
  }
}

describe('MarkdownAnswer: a table too large to draw', () => {
  // The parser pads every row to the header's width: 256 columns and 256
  // one-value rows are about 1,500 characters and 65,536 cells.
  const header = `${'|a'.repeat(256)}|\n${'|-'.repeat(256)}|\n`;
  const giant = header + 'x\n'.repeat(256);

  it('is shown as plain text and builds no table', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const root = draw(giant);

      expect(root.querySelector('table')).toBeNull();
      expect(root.querySelectorAll('*').length).toBeLessThan(10);
      expect(root.querySelector('.gemina-chat__md-plain')?.textContent).toBe(giant);
      // Said once, and with no text of the answer.
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls[0])).not.toContain('|a');
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ['carriage returns for line ends', giant.replace(/\n/g, '\r')],
    ['Windows line ends', giant.replace(/\n/g, '\r\n')],
    ['rows of non-breaking spaces', header + '\u00a0\n'.repeat(256)],
    ['blank lines between the rows', header + 'x\n\n'.repeat(256)],
    ['Unicode line separators', giant.replace(/\n/g, '\u2028')],
  ])('is not drawn with %s either', (_label, text) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const root = draw(text);

      expect(root.querySelectorAll('*').length).toBeLessThan(10);
      expect(root.querySelector('.gemina-chat__md-plain')).not.toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  it('still draws a large ordinary table', () => {
    const rows = Array.from({ length: 120 }, (_, i) => `| v${i} | ${i} | a | b | c | d | e | f |`).join('\n');
    const root = draw(`| A | B | C | D | E | F | G | H |\n|--|--|--|--|--|--|--|--|\n${rows}`);

    expect(root.querySelectorAll('tbody tr')).toHaveLength(120);
    expect(root.querySelectorAll('td')).toHaveLength(960);
  });

  it('still draws a long answer in prose that holds a small table', () => {
    const prose = Array.from({ length: 150 }, (_, i) => `Line ${i}.`).join('\r\n\r\n');
    const root = draw(`${prose}\r\n\r\n| A | B |\r\n|--|--|\r\n| 1 | 2 |`);

    expect(root.querySelectorAll('td')).toHaveLength(2);
  });
});

describe('MarkdownAnswer: ordinary answers', () => {
  it('draws a table with its alignment, inside a region that scrolls sideways', () => {
    const root = draw('| Vendor | Total |\n|:--|--:|\n| Acme \\| Co | **1,200.00** |\n| B_C_D | 5 |');

    const scroller = root.querySelector('.gemina-chat__md-table');
    expect(scroller?.getAttribute('tabindex')).toBe('0');
    expect(scroller?.getAttribute('role')).toBe('region');
    const cells = Array.from(root.querySelectorAll('td')).map((cell) => cell.textContent);
    expect(cells).toEqual(['Acme | Co', '1,200.00', 'B_C_D', '5']);
    // Markdown's "right" is the end of the reading direction: the left, in a Hebrew table.
    expect((root.querySelectorAll('td')[0] as HTMLElement).style.textAlign).toBe('start');
    expect((root.querySelectorAll('td')[1] as HTMLElement).style.textAlign).toBe('end');
    expect(root.querySelector('td strong')?.textContent).toBe('1,200.00');
    expectOnlyChosenMarkup(root);
  });

  it('draws lists, emphasis and inline code', () => {
    const root = draw('1. one\n2. two\n   - nested *it* `code`');

    expect(root.querySelectorAll('ol > li')).toHaveLength(2);
    expect(root.querySelector('ol ul li em')?.textContent).toBe('it');
    expect(root.querySelector('ol ul li code')?.textContent).toBe('code');
    expectOnlyChosenMarkup(root);
  });

  it('draws an escaped character of a copied value as itself', () => {
    // The chat is told to put a backslash before these in a value from a document.
    const root = draw('Invoice INV\\[7\\] from A\\*B\\_C \\#1, see \\[note\\](x)');

    expect(root.querySelector('p')?.textContent).toBe('Invoice INV[7] from A*B_C #1, see [note](x)');
    expect(root.querySelector('a, em, strong, h3')).toBeNull();
    expectOnlyChosenMarkup(root);
  });

  it('draws a single line as a paragraph and leaves lone * and _ alone', () => {
    const root = draw('5 * 3 * 2 for snake_case_name');

    expect(root.querySelector('p')?.textContent).toBe('5 * 3 * 2 for snake_case_name');
    expect(root.querySelector('em')).toBeNull();
  });

  it('keeps every heading small and gives none an id', () => {
    const root = draw('# One\n\n## Two\n\n### Three\n\n#### Four\n\n###### Six');

    expect(Array.from(root.querySelectorAll('h3')).map((h) => h.textContent)).toEqual(['One', 'Two', 'Three']);
    expect(Array.from(root.querySelectorAll('h4')).map((h) => h.textContent)).toEqual(['Four', 'Six']);
    expect(root.querySelector('h1, h2, h5, h6')).toBeNull();
    expect(root.querySelector('[id]')).toBeNull();
    expectOnlyChosenMarkup(root);
  });

  it('shows code as written, left to right', () => {
    const root = draw('```js\nconst a = "<b>";\n```');

    const pre = root.querySelector('pre');
    expect(pre?.getAttribute('dir')).toBe('ltr');
    expect(pre?.textContent).toBe('const a = "<b>";');
    expectOnlyChosenMarkup(root);
  });

  it('keeps a figure that stands between two rules', () => {
    // "---" on the first line is a rule in an answer, never front matter.
    const root = draw('---\n\nTotal: **1,200 ILS**\n\n---\nPaid: 0');

    expect(root.textContent).toContain('Total: 1,200 ILS');
    expect(root.textContent).toContain('Paid: 0');
    expectOnlyChosenMarkup(root);
  });

  it('gives what a cell holds its own direction, and leaves the cell on the table\'s side', () => {
    // In a Hebrew table a browser shows a bare "1 200" as "200 1", and
    // "1 200 ILS" as "ILS 200 1", unless the cell's text stands apart.
    const root = draw('| ספק | סכום |\n|:--|--:|\n| אקמה | 1 200 |\n| בטא | **1 200** |\n| גמא | 1 200 ILS |');

    const cells = Array.from(root.querySelectorAll('th, td'));
    expect(cells).toHaveLength(8);
    for (const cell of cells) {
      expect(cell.children).toHaveLength(1);
      const held = cell.firstElementChild as HTMLElement;
      expect(held.tagName).toBe('SPAN');
      expect(held.style.unicodeBidi).toBe('plaintext');
      expect(held.textContent).toBe(cell.textContent);
    }
    expect((root.querySelector('td span strong') as HTMLElement).style.unicodeBidi).toBe('plaintext');
    expectNothingHiddenFromDirectionSearch(root);
    expectOnlyChosenMarkup(root);
  });

  it('sets a bold, italic or struck run apart from the sentence around it', () => {
    const root = draw('הסכום הוא **1 200** ולא *1 500* או ~~1 900~~');

    for (const tag of ['strong', 'em', 'del']) {
      expect((root.querySelector(tag) as HTMLElement).style.unicodeBidi).toBe('plaintext');
    }
    expectNothingHiddenFromDirectionSearch(root);
  });

  it('a list with blank lines between its items still finds its direction from them', () => {
    // The parser wraps each such item in a paragraph. With a direction of its
    // own, that paragraph would hide its text from the list.
    const root = draw('1. ראשון\n\n2. שני\n\n   - פנימי');

    expect(root.querySelector('ol')?.getAttribute('dir')).toBe('auto');
    expect(root.querySelectorAll('ol > li > p')).toHaveLength(2);
    expect(root.querySelector('ol > li > p[dir]')).toBeNull();
    // A list inside an item is a list of its own.
    expect(root.querySelector('ol > li > ul')?.getAttribute('dir')).toBe('auto');
  });

  it('a quote finds its direction from the paragraphs it holds', () => {
    const root = draw('> ציטוט ראשון\n>\n> ציטוט שני');

    expect(root.querySelector('blockquote')?.getAttribute('dir')).toBe('auto');
    expect(root.querySelectorAll('blockquote > p').length).toBeGreaterThan(0);
    expect(root.querySelector('blockquote > p[dir]')).toBeNull();
  });

  it('a paragraph that opens with a bold Hebrew word still finds its direction from it', () => {
    const root = draw('**סיכום**');

    expect(root.querySelector('p')?.getAttribute('dir')).toBe('auto');
    expectNothingHiddenFromDirectionSearch(root);
  });

  it('keeps inline code left to right inside a Hebrew sentence', () => {
    // Without its own direction "+972 54 123 4567" is shown with its groups reversed.
    const root = draw('הטלפון הוא `+972 54 123 4567` לפי המסמך');

    const code = root.querySelector('p code');
    expect(code?.textContent).toBe('+972 54 123 4567');
    expect(code?.getAttribute('dir')).toBe('ltr');
  });

  it('lets each block find its own direction, for an answer that mixes languages', () => {
    const root = draw('שלום עולם\n\nHello world\n\n- פריט\n\n| עמודה |\n|--|\n| ערך |');

    for (const block of Array.from(root.querySelectorAll('p, ul, .gemina-chat__md-table'))) {
      expect(block.getAttribute('dir')).toBe('auto');
    }
    // A list and a table decide once: bullets and columns stay on one side.
    expect(root.querySelector('li[dir], table[dir], th[dir], td[dir]')).toBeNull();
  });

  it('leaves direction to the host when the host fixed it', () => {
    const root = draw('שלום עולם\n\n- פריט\n\n| עמודה |\n|--|\n| ערך |\n\n```\ncode\n```', false);

    expect(root.querySelector('p[dir], ul[dir], div[dir], table[dir]')).toBeNull();
    expect(root.querySelector('pre')?.getAttribute('dir')).toBe('ltr');
  });
});

describe('MarkdownAnswer: text that came out of a document', () => {
  it('shows raw HTML as text and draws none of it', () => {
    const root = draw(
      'a <img src=x onerror=alert(1)> b <script>alert(1)</script> <iframe src="https://x.example"></iframe>\n\n' +
        '<div onclick="x()">block</div>\n\n<style>p{color:red}</style>',
    );

    expect(root.querySelector('img, script, iframe, style, [onclick], [onerror]')).toBeNull();
    expect(root.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(root.textContent).toContain('<script>alert(1)</script>');
    expectOnlyChosenMarkup(root);
  });

  it('draws no image: the page never fetches an address an answer names', () => {
    const root = draw('before ![the alt text](https://tracker.example/p.png) after');

    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('[src]')).toBeNull();
    expect(root.textContent).toContain('the alt text');
    expectOnlyChosenMarkup(root);
  });

  it('draws no link of any kind, and keeps the words', () => {
    const root = draw(
      '[x](javascript:alert(1)) [y](https://ok.example) [z](data:text/html,hi) ' +
        '<https://auto.example> https://bare.example [ref][1]\n\n[1]: https://ref.example',
    );

    expect(root.querySelector('a, [href]')).toBeNull();
    for (const words of ['x', 'y', 'z', 'https://auto.example', 'https://bare.example', 'ref']) {
      expect(root.textContent).toContain(words);
    }
    expectOnlyChosenMarkup(root);
  });

  it('gives a footnote no id and no anchor', () => {
    const root = draw('text[^config]\n\n[^config]: note');

    expect(root.querySelector('[id], a, footer')).toBeNull();
    expect(root.textContent).toContain('note');
    expectOnlyChosenMarkup(root);
  });

  it('draws a task list without form controls', () => {
    const root = draw('- [ ] open\n- [x] done');

    expect(root.querySelector('input')).toBeNull();
    expect(Array.from(root.querySelectorAll('li')).map((li) => li.textContent?.trim())).toEqual([
      '☐ open',
      '☑ done',
    ]);
    expectOnlyChosenMarkup(root);
  });

  it('reads component-like text and braces as text', () => {
    const root = draw('<Foo bar={() => alert(1)} />\n\n{alert(1)}');

    expect(root.textContent).toContain('<Foo bar={() => alert(1)} />');
    expect(root.textContent).toContain('{alert(1)}');
    expectOnlyChosenMarkup(root);
  });
});

describe('MarkdownAnswer: a parser failure', () => {
  it('shows the answer as plain text and says so on the console, without the text', async () => {
    vi.resetModules();
    vi.doMock('markdown-to-jsx', () => ({
      compiler: () => {
        throw new Error('parser defect');
      },
    }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { MarkdownAnswer: Isolated } = await import('../src/internal/markdown-answer');
      const { container } = render(<Isolated text={'**kept** as written'} ownDirection />);

      expect(container.textContent).toBe('**kept** as written');
      expect(container.querySelector('.gemina-chat__md-plain')).not.toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls[0])).not.toContain('kept');
    } finally {
      warn.mockRestore();
      vi.doUnmock('markdown-to-jsx');
      vi.resetModules();
    }
  });
});
