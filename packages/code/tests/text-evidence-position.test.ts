import assert from 'node:assert/strict';
import { test } from 'node:test';

import { offsetPosition } from '../src/adapters/build-system/shared.js';
import { positionAt, sourceText } from '../src/infrastructure/extractors/text-evidence.js';

// The prefix-rescanning lookups that evidence spans used before the line index; they define the expected positions.
function rescanNewlines(content: string, index: number): { line: number; col: number } {
  const prefix = content.slice(0, Math.max(0, index));
  let line = 1;
  let lineStart = 0;
  for (let newline = prefix.indexOf('\n'); newline >= 0; newline = prefix.indexOf('\n', lineStart)) {
    line += 1;
    lineStart = newline + 1;
  }
  return { line, col: prefix.length - lineStart + 1 };
}

function splitLines(content: string, index: number): { line: number; col: number } {
  const lines = content.slice(0, Math.max(0, index)).split(/\r?\n/);
  return { line: lines.length, col: (lines.at(-1)?.length ?? 0) + 1 };
}

test('positionAt reports 1-based line and column at line edges, CRLF and out-of-range offsets', () => {
  const text = sourceText('ab\r\ncd\n\nef\n');
  const at = (index: number) => {
    const { line, col } = positionAt(text, index);
    return [line, col];
  };
  assert.deepEqual(at(0), [1, 1]);
  assert.deepEqual(at(3), [1, 4], 'a carriage return stays in the column');
  assert.deepEqual(at(4), [2, 1], 'the offset after a newline starts the next line');
  assert.deepEqual(at(7), [3, 1], 'an empty line');
  assert.deepEqual(at(11), [5, 1], 'after the last newline');
  assert.deepEqual(at(99), [5, 1], 'past the end clamps to the end');
  assert.deepEqual(at(-5), [1, 1]);
  assert.deepEqual(at(Number.NaN), [1, 1]);
  assert.deepEqual(at(5.9), [2, 2], 'fractional offsets truncate like String.slice');
  assert.deepEqual(positionAt(sourceText(''), 3), { line: 1, col: 1 });
});

test('positionAt agrees with the previous prefix rescans at every offset', () => {
  const samples = ['', 'x', '\n', '\n\n', 'a\r\nb\r\n', 'a\rb\rc', 'lead\n\n\ntrail', 'u v w\nz', 'é\n😀x\r\n'];
  for (const content of samples) {
    const text = sourceText(content);
    const offsets = [Number.NaN, Number.POSITIVE_INFINITY, -1, 0.5, content.length + 0.5];
    for (let index = -2; index <= content.length + 2; index += 1) offsets.push(index);
    for (const index of offsets) {
      const label = `${JSON.stringify(content)} at ${index}`;
      assert.deepEqual(positionAt(text, index), rescanNewlines(content, index), label);
      assert.deepEqual(positionAt(text, index), splitLines(content, index), label);
      assert.deepEqual(offsetPosition(content, index), splitLines(content, index), label);
    }
  }
});
