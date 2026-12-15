import { describe, expect, it } from 'vitest';

import {
  classifyFile,
  isDependencyManifest,
  isGenerated,
  isLockfile,
  isSourceFile,
  isTestFile,
} from '../src/analysis/classify.js';
import { makeFile } from './helpers.js';

describe('path classification', () => {
  it.each([
    ['package-lock.json', true],
    ['web/yarn.lock', true],
    ['go.sum', true],
    ['package.json', false],
  ])('isLockfile(%s) = %s', (path, expected) => {
    expect(isLockfile(path)).toBe(expected);
  });

  it.each([
    ['dist/index.js', true],
    ['static/app.min.js', true],
    ['api/service.pb.go', true],
    ['src/__snapshots__/a.test.ts.snap', true],
    ['src/builder.ts', false],
  ])('isGenerated(%s) = %s', (path, expected) => {
    expect(isGenerated(path)).toBe(expected);
  });

  it.each([
    ['test/res.send.js', true],
    ['src/foo.test.ts', true],
    ['pkg/handler_test.go', true],
    ['tests/test_api.py', true],
    ['src/latest.ts', false],
  ])('isTestFile(%s) = %s', (path, expected) => {
    expect(isTestFile(path)).toBe(expected);
  });

  it('treats non-test code as source', () => {
    expect(isSourceFile('lib/response.js')).toBe(true);
    expect(isSourceFile('test/res.send.js')).toBe(false);
    expect(isSourceFile('README.md')).toBe(false);
  });

  it('recognises dependency manifests', () => {
    expect(isDependencyManifest('package.json')).toBe(true);
    expect(isDependencyManifest('requirements-dev.txt')).toBe(true);
    expect(isDependencyManifest('src/app.csproj')).toBe(true);
    expect(isDependencyManifest('src/index.ts')).toBe(false);
  });
});

describe('classifyFile', () => {
  it('flags binary files by extension or by a missing patch with no line changes', () => {
    expect(classifyFile(makeFile('logo.png')).binary).toBe(true);
    expect(classifyFile(makeFile('data.unknown', undefined, { status: 'added' })).binary).toBe(true);
    expect(classifyFile(makeFile('moved.ts', undefined, { status: 'renamed' })).binary).toBe(false);
  });

  it('reports whether a patch is available', () => {
    expect(classifyFile(makeFile('a.ts', '@@ -1 +1 @@\n-a\n+b')).patch_available).toBe(true);
    expect(classifyFile(makeFile('huge.ts', undefined, { changes: 9000 })).patch_available).toBe(false);
  });
});
