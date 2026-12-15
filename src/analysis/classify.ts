import type { GhPullFile } from '../github/types.js';

/** Path classification helpers. All checks are deterministic and path-based. */

const LOCKFILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'Gemfile.lock',
  'Cargo.lock',
  'poetry.lock',
  'Pipfile.lock',
  'uv.lock',
  'composer.lock',
  'go.sum',
  'mix.lock',
  'pubspec.lock',
  'Podfile.lock',
  'flake.lock',
  'packages.lock.json',
]);

const MANIFESTS = new Set([
  'package.json',
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'Pipfile',
  'go.mod',
  'Cargo.toml',
  'Gemfile',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'composer.json',
  'pubspec.yaml',
  'mix.exs',
]);

const GENERATED_PATTERNS: RegExp[] = [
  /(^|\/)(dist|build|out|vendor|node_modules|__generated__|generated)\//,
  /\.min\.(js|css)$/,
  /\.(js|css)\.map$/,
  /\.pb\.go$/,
  /_pb2(_grpc)?\.pyi?$/,
  /\.generated\.[a-z]+$/i,
  /\.g\.dart$/,
  /\.freezed\.dart$/,
  /(^|\/)__snapshots__\//,
  /\.snap$/,
];

const BINARY_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'tiff', 'psd',
  'pdf', 'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'jar', 'war',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'mp3', 'mp4', 'mov', 'avi', 'wav', 'ogg', 'webm',
  'exe', 'dll', 'so', 'dylib', 'a', 'o', 'class', 'pyc', 'wasm',
  'sqlite', 'db', 'bin', 'docx', 'xlsx', 'pptx',
]);

const SOURCE_EXTENSIONS = new Set([
  'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'py', 'go', 'rb', 'java', 'kt', 'kts',
  'rs', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'php', 'swift', 'scala', 'dart', 'ex', 'exs', 'vue', 'svelte',
]);

const TEST_PATTERNS: RegExp[] = [
  /(^|\/)(test|tests|__tests__|spec|specs|testing)\//,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /_test\.(go|py|rb|exs)$/,
  /(^|\/)test_[^/]+\.py$/,
  /Tests?\.(java|kt|cs|swift)$/,
  /_spec\.rb$/,
];

export function basename(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? path : path.slice(i + 1);
}

function extension(path: string): string {
  const name = basename(path);
  const i = name.lastIndexOf('.');
  return i <= 0 ? '' : name.slice(i + 1).toLowerCase();
}

export const isLockfile = (path: string): boolean => LOCKFILES.has(basename(path));

export const isDependencyManifest = (path: string): boolean =>
  MANIFESTS.has(basename(path)) || /(^|\/)requirements[^/]*\.txt$/.test(path) || /\.csproj$/.test(path);

export const isGenerated = (path: string): boolean => GENERATED_PATTERNS.some((re) => re.test(path));

export const isBinaryPath = (path: string): boolean => BINARY_EXTENSIONS.has(extension(path));

export const isTestFile = (path: string): boolean => TEST_PATTERNS.some((re) => re.test(path));

export const isSourceFile = (path: string): boolean =>
  SOURCE_EXTENSIONS.has(extension(path)) && !isTestFile(path) && !isGenerated(path);

export interface FileFlags {
  generated: boolean;
  lockfile: boolean;
  binary: boolean;
  test: boolean;
  /** False when GitHub returned no patch (binary, too large, or a pure rename). */
  patch_available: boolean;
}

export function classifyFile(file: GhPullFile): FileFlags {
  const patchAvailable = typeof file.patch === 'string' && file.patch.length > 0;
  return {
    generated: isGenerated(file.filename),
    lockfile: isLockfile(file.filename),
    // GitHub omits the patch for binary files; a missing patch with no line
    // changes on a non-rename is the best signal we have besides the extension.
    binary:
      isBinaryPath(file.filename) ||
      (!patchAvailable && file.changes === 0 && file.status !== 'renamed' && file.status !== 'removed'),
    test: isTestFile(file.filename),
    patch_available: patchAvailable,
  };
}

/** Files that rarely deserve line-by-line review and are skipped by default. */
export function isLowSignal(flags: FileFlags): boolean {
  return flags.generated || flags.lockfile || flags.binary;
}
