/**
 * Finds which character of a custom panel's text a click is on. The page measures the drawn
 * glyphs instead of dividing by a cell width: a wide character's fallback font is rarely
 * exactly two cells wide. The server turns the character into the terminal column.
 */
export interface PanelTextPoint {
  /** Index of the line shown. */
  line: number;
  /** Index of the character in that line (UTF-16 units); its length when right of the text. */
  char: number;
}

/** A click on a component's text, addressed to the lines the component last rendered. */
export interface CustomPanelClick {
  row: number;
  char: number;
  clickCount: number;
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
}

/** Between two lines' glyphs is still on a line; the panel's padding is not. */
const LINE_GAP_PX = 4;

function caretAt(document: Document, x: number, y: number): { node: Node; offset: number } | null {
  if (typeof document.caretPositionFromPoint === "function") {
    const position = document.caretPositionFromPoint(x, y);
    return position && { node: position.offsetNode, offset: position.offset };
  }
  // WebKit (the desktop app on macOS) before caretPositionFromPoint.
  const range = document.caretRangeFromPoint?.(x, y);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
}

function characterRect(root: Node, start: number, end: number): DOMRect | null {
  const walker = root.ownerDocument!.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let passed = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = (node as Text).data.length;
    if (start < passed + length) {
      const range = root.ownerDocument!.createRange();
      range.setStart(node, start - passed);
      range.setEnd(node, Math.min(end - passed, length));
      return range.getBoundingClientRect();
    }
    passed += length;
  }
  return null;
}

export function panelTextPointAt(root: HTMLElement, x: number, y: number): PanelTextPoint | null {
  const document = root.ownerDocument;
  const caret = caretAt(document, x, y);
  if (!caret || !root.contains(caret.node)) return null;

  const range = document.createRange();
  range.selectNodeContents(root);
  const bounds = range.getBoundingClientRect();
  if (y < bounds.top - LINE_GAP_PX || y > bounds.bottom + LINE_GAP_PX) return null;

  range.setEnd(caret.node, caret.offset);
  const text = root.textContent ?? "";
  const index = range.toString().length;
  const lineStart = text.lastIndexOf("\n", index - 1) + 1;
  const nextBreak = text.indexOf("\n", index);
  const lineEnd = nextBreak === -1 ? text.length : nextBreak;
  const line = text.slice(0, lineStart).split("\n").length - 1;

  // The caret goes to the nearer edge of a character, so the click is on the one before or after.
  const before = /[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(text.slice(lineStart, index)) ? index - 2 : index - 1;
  const after = index + (/^[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(text.slice(index, index + 2)) ? 2 : 1);
  for (const [start, end] of [[before, index], [index, after]]) {
    if (start < lineStart || end > lineEnd) continue;
    const rect = characterRect(root, start, end);
    if (rect && x >= rect.left && x < rect.right) return { line, char: start - lineStart };
  }
  return index === lineEnd ? { line, char: lineEnd - lineStart } : null;
}
