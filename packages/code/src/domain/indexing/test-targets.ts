import path from 'node:path';

/** The files that a test covers by its name, such as `store.go` for `store_test.go`. */
export function inferFilenameTestTargets(
  relativePath: string,
  language: string,
  filePathSet: ReadonlySet<string>
): string[] {
  const basename = path.posix.basename(relativePath);
  if (language === 'java' || language === 'kotlin') {
    const stem = basename.replace(/\.(?:java|kt)$/, '').replace(/(?:Tests?|Spec)$/, '');
    if (stem === basename) return [];
    return candidateTargetsForStem(relativePath, stem, ['.java', '.kt'], filePathSet);
  }
  if (language === 'python') {
    const match = basename.match(/^(?:test_(.+)|(.+)_test)\.py$/);
    const stem = match?.[1] ?? match?.[2];
    return stem ? candidateTargetsForStem(relativePath, stem, ['.py'], filePathSet) : [];
  }
  if (language === 'go') {
    const stem = basename.match(/^(.+)_test\.go$/)?.[1];
    return stem ? candidateTargetsForStem(relativePath, stem, ['.go'], filePathSet) : [];
  }
  if (language === 'rust') {
    const stem = basename.match(/^(.+)_(?:test|spec)\.rs$/)?.[1];
    return stem ? candidateTargetsForStem(relativePath, stem, ['.rs'], filePathSet) : [];
  }
  return [];
}

function candidateTargetsForStem(
  relativePath: string,
  stem: string,
  extensions: readonly string[],
  filePathSet: ReadonlySet<string>
): string[] {
  const dirname = path.posix.dirname(relativePath);
  for (const candidateDir of sourceCandidateDirectories(dirname)) {
    const matches = extensions
      .map((extension) => path.posix.join(candidateDir, `${stem}${extension}`))
      .filter((candidate) => filePathSet.has(candidate));
    if (matches.length > 0) return matches.sort();
  }
  return [];
}

function sourceCandidateDirectories(dirname: string): string[] {
  const candidates = [dirname];
  const segments = dirname.split('/');
  if (segments[0] === 'src' && segments[1] === 'test') {
    const languageRoot = segments[2];
    if (languageRoot === 'java' || languageRoot === 'kotlin') {
      candidates.push(['src', 'main', languageRoot, ...segments.slice(3)].join('/'));
      candidates.push(['src', 'main', languageRoot === 'java' ? 'kotlin' : 'java', ...segments.slice(3)].join('/'));
    } else {
      candidates.push(['src', 'main', ...segments.slice(2)].join('/'));
    }
  }
  for (const testSegment of ['test', 'tests']) {
    const index = segments.indexOf(testSegment);
    if (index === 0) {
      candidates.push(['src', ...segments.slice(1)].join('/'));
    }
    if (index > 0 && segments[index - 1] !== 'src') {
      candidates.push([...segments.slice(0, index), 'src', ...segments.slice(index + 1)].join('/'));
    }
  }
  return [...new Set(candidates)];
}
