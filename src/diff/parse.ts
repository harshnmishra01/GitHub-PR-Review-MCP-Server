/**
 * Parser for the per-file `patch` strings GitHub returns from
 * `GET /repos/{owner}/{repo}/pulls/{n}/files`.
 *
 * Each line gets its old/new line number and its GitHub "diff position": the
 * first line after the first `@@` header is position 1, and every following
 * line (including later `@@` headers) adds one.
 */

export type DiffLineKind = 'add' | 'del' | 'context' | 'hunk' | 'meta';

export interface DiffLine {
  kind: DiffLineKind;
  /** The raw patch line, including its +/-/space prefix. */
  raw: string;
  oldLine: number | null;
  newLine: number | null;
  /** GitHub diff position; 0 for the first hunk header. */
  position: number;
}

export interface Hunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Body lines, excluding the header line. */
  lines: DiffLine[];
  /** Position of this hunk's header. */
  headerPosition: number;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function parsePatch(patch: string): Hunk[] {
  const hunks: Hunk[] = [];
  const rows = patch.split('\n');
  // A trailing newline produces an empty final element that is not a diff line.
  if (rows.length > 0 && rows[rows.length - 1] === '') rows.pop();

  let current: Hunk | null = null;
  let position = -1;
  let oldLine = 0;
  let newLine = 0;

  for (const raw of rows) {
    const m = HUNK_RE.exec(raw);
    if (m) {
      position++;
      oldLine = Number(m[1]);
      newLine = Number(m[3]);
      current = {
        header: raw,
        oldStart: oldLine,
        oldLines: m[2] === undefined ? 1 : Number(m[2]),
        newStart: newLine,
        newLines: m[4] === undefined ? 1 : Number(m[4]),
        lines: [],
        headerPosition: position,
      };
      hunks.push(current);
      continue;
    }
    if (!current) continue; // Content before the first hunk header (not produced by GitHub).
    position++;
    const prefix = raw[0];
    if (prefix === '+') {
      current.lines.push({ kind: 'add', raw, oldLine: null, newLine: newLine++, position });
    } else if (prefix === '-') {
      current.lines.push({ kind: 'del', raw, oldLine: oldLine++, newLine: null, position });
    } else if (prefix === '\\') {
      current.lines.push({ kind: 'meta', raw, oldLine: null, newLine: null, position });
    } else {
      current.lines.push({ kind: 'context', raw, oldLine: oldLine++, newLine: newLine++, position });
    }
  }
  return hunks;
}

export type Side = 'LEFT' | 'RIGHT';

export interface LineTarget {
  position: number;
  hunkIndex: number;
  kind: DiffLineKind;
}

/**
 * Map `"<side>:<line>"` to where that line sits in the diff. RIGHT covers
 * added and context lines (new file numbering); LEFT covers deleted and
 * context lines (old file numbering). Only these lines accept review comments.
 */
export function buildLineMap(hunks: Hunk[]): Map<string, LineTarget> {
  const map = new Map<string, LineTarget>();
  hunks.forEach((hunk, hunkIndex) => {
    for (const l of hunk.lines) {
      if (l.newLine !== null) map.set(`RIGHT:${l.newLine}`, { position: l.position, hunkIndex, kind: l.kind });
      if (l.oldLine !== null) map.set(`LEFT:${l.oldLine}`, { position: l.position, hunkIndex, kind: l.kind });
    }
  });
  return map;
}

/** Number of added plus deleted lines in a hunk. */
export function changedLineCount(hunk: Hunk): number {
  return hunk.lines.filter((l) => l.kind === 'add' || l.kind === 'del').length;
}
