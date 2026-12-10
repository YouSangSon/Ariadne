

// Case conversion can change UTF-16 lengths, but preserves the order of line feeds.
export function originalLineRange(content: string, searchedContent: string, matchIndex: number): { start: number; end: number } {
  let original = 0;
  for (let newline = searchedContent.indexOf('\n'); newline >= 0 && newline <= matchIndex;
    newline = searchedContent.indexOf('\n', newline + 1)) {
    original = content.indexOf('\n', original) + 1;
  }
  const newline = content.indexOf('\n', original);
  return { start: original, end: newline < 0 ? content.length : newline };
}

export type SourceText = { readonly content: string; readonly lineStarts: readonly number[] };

// Index line starts once per content so each evidence position is a binary search, not a rescan of the prefix.
export function sourceText(content: string): SourceText {
  const lineStarts = [0];
  for (let newline = content.indexOf('\n'); newline >= 0; newline = content.indexOf('\n', newline + 1)) {
    lineStarts.push(newline + 1);
  }
  return { content, lineStarts };
}

// 1-based line and column of the end of content.slice(0, max(0, index)); only '\n' ends a line, so '\r' stays in the column.
export function positionAt({ content, lineStarts }: SourceText, index: number): { line: number; col: number } {
  const offset = Math.min(content.length, Math.trunc(Math.max(0, index)) || 0);
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (lineStarts[middle]! <= offset) low = middle;
    else high = middle - 1;
  }
  return { line: low + 1, col: offset - lineStarts[low]! + 1 };
}
