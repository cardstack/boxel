import type { DiffLine } from '@cardstack/pretui/components/diff-block';

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

// A unified diff, as the history operations answer with one, in the lines
// Pret UI's DiffBlock draws: the file headers dropped, each hunk's lines
// numbered in the new file (the old one for a removal), and the unchanged
// lines between two hunks folded into a skip.
export function unifiedDiffLines(diff: string): DiffLine[] {
  let lines: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (let text of diff.split('\n')) {
    let header = HUNK_HEADER.exec(text);
    if (header) {
      let newStart = Number(header[3]);
      if (inHunk && newStart > newLine) {
        lines.push({ text: '', skip: newStart - newLine });
      }
      oldLine = Number(header[1]);
      newLine = newStart;
      inHunk = true;
      continue;
    }
    if (!inHunk || text.startsWith('\\')) {
      // A file header, or git's "\ No newline at end of file".
      continue;
    }
    if (text.startsWith('+')) {
      lines.push({ op: 'add', text: text.slice(1), n: newLine++ });
    } else if (text.startsWith('-')) {
      lines.push({ op: 'del', text: text.slice(1), n: oldLine++ });
    } else if (text.startsWith(' ')) {
      lines.push({ text: text.slice(1), n: newLine++ });
      oldLine++;
    }
  }
  return lines;
}
