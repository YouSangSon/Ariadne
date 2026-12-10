import assert from 'node:assert/strict';
import { test } from 'node:test';

import { GoSemanticAdapter } from '../src/adapters/multi-language-regex.js';
import type { PendingRelation } from '../src/adapters/types.js';

test('Go imports cover named specs, skip import-like strings and point at the spec line', async () => {
  const content = [
    'package edge // import "example.com/edge"',
    '',
    'import "fmt"',
    'import alias "example.com/alias"',
    'import _ "example.com/blank"',
    'import . "example.com/dot"',
    '',
    'import (',
    '\t"os"',
    '',
    '\t"sort"',
    '\tgrouped "example.com/grouped"',
    '\t_ "embed"',
    '\t. "strings"',
    '\t"example.com/commented" // trailing comment',
    ')',
    '',
    'const script = `',
    'import (',
    '\t"inside/raw/group"',
    ')',
    'import "inside/raw/single"',
    '`',
    '',
    'var command = "exec " +',
    '\t"/bin/dd if=/dev/zero\\n"',
    ''
  ].join('\n');

  assert.deepEqual(await importRows(content), [
    ['fmt', 3, 3, 'import "fmt"'],
    ['example.com/alias', 4, 4, 'import alias "example.com/alias"'],
    ['example.com/blank', 5, 5, 'import _ "example.com/blank"'],
    ['example.com/dot', 6, 6, 'import . "example.com/dot"'],
    ['os', 9, 9, '"os"'],
    ['sort', 11, 11, '"sort"'],
    ['example.com/grouped', 12, 12, 'grouped "example.com/grouped"'],
    ['embed', 13, 13, '_ "embed"'],
    ['strings', 14, 14, '. "strings"'],
    ['example.com/commented', 15, 15, '"example.com/commented"']
  ]);
});

test('Go imports after a cgo preamble comment stay visible', async () => {
  const content = [
    'package cgo',
    '',
    '/*',
    '#include <stdlib.h>',
    'const char *greeting = "hi";',
    '*/',
    'import "C"',
    '',
    'import "unsafe"',
    ''
  ].join('\n');

  assert.deepEqual(await importRows(content), [
    ['C', 7, 7, 'import "C"'],
    ['unsafe', 9, 9, 'import "unsafe"']
  ]);
});

test('Go declarations include grouped type members and type parameters', async () => {
  const content = [
    'package shapes',
    '',
    'type (',
    '\tGrouped struct{}',
    '\tGroupedIface interface {',
    '\t\tMethod() (int, error)',
    '\t}',
    '\tNamed string',
    '\tOuter struct {',
    '\t\tInner struct{ X int }',
    '\t}',
    ')',
    '',
    'type Stack[T any] struct{ items []T }',
    '',
    'func Map[S ~[]E, E any](xs S) []E { return nil }',
    '',
    'func (s *Stack[T]) Push(v T) {}',
    '',
    'type Plain struct{}',
    ''
  ].join('\n');

  const declarations = (await relations(content))
    .filter((relation) => relation.kind === 'DECLARES')
    .map((relation) => {
      const evidence = relation.evidence?.[0];
      return [relation.metadata?.provenance, evidence?.startLine, evidence?.endLine, evidence?.snippet];
    })
    .sort((a, b) => Number(a[1]) - Number(b[1]));
  assert.deepEqual(declarations, [
    ['type:Grouped', 4, 4, 'Grouped struct{}'],
    ['type:GroupedIface', 5, 5, 'GroupedIface interface {'],
    ['type:Outer', 9, 9, 'Outer struct {'],
    ['type:Stack', 14, 14, 'type Stack[T any] struct{ items []T }'],
    ['func:Map', 16, 16, 'func Map[S ~[]E, E any](xs S) []E { return nil }'],
    ['func:Push', 18, 18, 'func (s *Stack[T]) Push(v T) {}'],
    ['type:Plain', 20, 20, 'type Plain struct{}']
  ]);
});

async function importRows(content: string): Promise<unknown[][]> {
  return (await relations(content))
    .filter((relation) => relation.kind === 'DEPENDS_ON')
    .map((relation) => {
      const evidence = relation.evidence?.[0];
      return [relation.metadata?.provenance, evidence?.startLine, evidence?.endLine, evidence?.snippet];
    })
    .sort((a, b) => Number(a[1]) - Number(b[1]));
}

async function relations(content: string): Promise<PendingRelation[]> {
  const file = { absolutePath: '/repo/go/sample.go', relativePath: 'go/sample.go', language: 'go', content, hash: 'go' };
  const run = new GoSemanticAdapter().start({ repoRoot: '/repo', indexRunId: 1, adapterRunId: 1, indexedFiles: [file] }, [file]);
  const result: PendingRelation[] = [];
  for await (const event of run.process(file)) {
    if (event.kind === 'relation') result.push(event.relation);
  }
  return result;
}
