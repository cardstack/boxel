import type { NodePath } from '@babel/traverse';
import type * as t from '@babel/types';

import { parseProgram } from '../module-ir/parse.ts';
import { unwrap } from '../module-ir/syntax.ts';
import type { Span } from '../module-ir/types.ts';
import type { ModuleSource } from '../translator/helpers.ts';
import {
  applyEdits,
  TOOL_DIRECTIVE,
  wholeLines,
  type Edit,
} from './convert-module.ts';
import { messageFor, type ReasonCode } from './reason-messages.ts';

export interface ModuleReason {
  code: ReasonCode;
  // Where the reason is in the module's source.
  span: Span;
}

// Starts every comment the codemod writes, and no other: a later run finds
// its own comments by it.
export const CODEMOD_MARKER = '@boxel-codemod';
const IS_CODEMOD_COMMENT = new RegExp(`^\\s*${CODEMOD_MARKER}(?!\\S)`);

const HEADING =
  "Boxel's BXL codemod couldn't convert the code below. From rollout stage 3 (Node only) on, cards that use it won't be indexed. What to change:";
// For code that only keeps a field elsewhere from being converted.
const TABLE_HEADING =
  "The code below keeps Boxel's BXL codemod from converting a computed field that reads the same data. From rollout stage 3 (Node only) on, cards with that field won't be indexed. What to change:";

const LINE_WIDTH = 80;

// Writes a comment above each class member, class, helper or other top-level
// statement that holds a reason, saying what to write instead. It replaces
// every comment an earlier run left, so one whose reason is gone goes too, and
// changes nothing else.
//
// `reasons` are all the reasons in this module's own source, as it is now.
// One that sits in another module belongs in that module's comments. When
// there are none, the module is left with no codemod comments. `comments` in
// the answer is how many it wrote.
export async function commentModule(
  { ir, source }: ModuleSource,
  reasons: ModuleReason[],
): Promise<{ source: string; comments: number }> {
  if (ir.parseError) {
    return { source, comments: 0 };
  }
  let old = (await commentsAndProgram(source)).comments
    .filter(isCodemodComment)
    .map((comment) => withSpaceAfter(source, comment));
  // The new ones are placed in the source without the old, so a comment that a
  // formatter or an author moved has no say in where its replacement goes.
  let output = applyEdits(
    source,
    old.map((span) => ({ span, text: '' })),
  );
  let moved = (offset: number) =>
    old.reduce(
      (to, { start, end }) => (end <= offset ? to - (end - start) : to),
      offset,
    );
  let { program, comments } = await commentsAndProgram(output);
  let newline = source.includes('\r\n') ? '\r\n' : '\n';
  let codesAt = new Map<number, Set<ReasonCode>>();
  for (let { code, span } of [...reasons].sort(
    (a, b) => a.span.start - b.span.start || a.span.end - b.span.end,
  )) {
    let start = startOf(program, {
      start: moved(span.start),
      end: moved(span.end),
    });
    codesAt.set(start, (codesAt.get(start) ?? new Set()).add(code));
  }
  let edits: Edit[] = [];
  for (let [start, codes] of codesAt) {
    let at = aboveDirectives(output, comments, start);
    let indent = /(?:^|\n)([ \t]*)$/.exec(output.slice(0, at))?.[1];
    let text = commentFor([...codes], indent ?? '', newline);
    edits.push({
      span: { start: at, end: at },
      // Beside other code on its line, the comment goes between the two.
      text: text + (indent === undefined ? ' ' : newline + indent),
    });
  }
  return { source: applyEdits(output, edits), comments: edits.length };
}

// A template's own comments aren't among these.
async function commentsAndProgram(source: string) {
  let { program } = await parseProgram(source);
  return { program, comments: (program.parent as t.File).comments ?? [] };
}

function isCodemodComment({ type, value }: t.Comment): boolean {
  return type === 'CommentBlock' && IS_CODEMOD_COMMENT.test(value);
}

// A codemod comment, with the line break or the space written after it.
function withSpaceAfter(source: string, comment: t.Comment): Span {
  let span = { start: comment.start!, end: comment.end! };
  let lines = wholeLines(source, span);
  if (lines.end > span.end) {
    // From the start of its line, so its indent goes too.
    return {
      start: source.lastIndexOf('\n', span.start - 1) + 1,
      end: lines.end,
    };
  }
  return source[span.end] === ' ' ? { ...span, end: span.end + 1 } : span;
}

// Where the class member that holds a span starts, its decorators included,
// or the top-level statement when no member of a top-level class does.
function startOf(program: NodePath<t.Program>, span: Span): number {
  let holds = ({ start, end }: t.Node) =>
    start! <= span.start && span.end <= end!;
  let statement = program.node.body.find(holds);
  if (!statement) {
    throw new Error(
      `no statement holds the reason at ${span.start}-${span.end}`,
    );
  }
  let member = classesIn(statement)
    .flatMap(({ body }) => body.body)
    .find(holds);
  return (member ?? statement).start!;
}

// The classes a top-level statement declares or assigns to a name.
function classesIn(statement: t.Statement): t.Class[] {
  let declared: t.Node | null | undefined =
    statement.type === 'ExportNamedDeclaration' ||
    statement.type === 'ExportDefaultDeclaration'
      ? statement.declaration
      : statement;
  let values =
    declared?.type === 'VariableDeclaration'
      ? declared.declarations.map(({ init }) => init)
      : [declared];
  return values.flatMap((value) => {
    let node = value && unwrap(value);
    return node?.type === 'ClassDeclaration' || node?.type === 'ClassExpression'
      ? [node]
      : [];
  });
}

// Above the comments right over the code that tell a tool about its next
// line, such as `// eslint-disable-next-line`, which a comment in between
// would take from the code. A directive may go on into more `//` lines.
function aboveDirectives(
  source: string,
  comments: t.Comment[],
  start: number,
): number {
  // Up to here, only directives and `//` lines.
  let edge = start;
  for (let comment of comments.filter(({ end }) => end! <= start).reverse()) {
    let isDirective = TOOL_DIRECTIVE.test(comment.value);
    if (
      !(isDirective || comment.type === 'CommentLine') ||
      !/^\s*$/.test(source.slice(comment.end!, edge)) ||
      !/(?:^|\n)[ \t]*$/.test(source.slice(0, comment.start!))
    ) {
      break;
    }
    edge = comment.start!;
    if (isDirective) {
      start = edge;
    }
  }
  return start;
}

// A block with a `*` on each line, which formatters indent and leave alone.
// It isn't a `/**` block, which an editor would show in place of the author's
// own description of the code.
function commentFor(
  codes: ReasonCode[],
  indent: string,
  newline: string,
): string {
  let width = LINE_WIDTH - indent.length - ' * '.length;
  let messages = codes.map((code) => ({ code, ...messageFor(code) }));
  let heading = codes.every((code) => code === 'table-changed')
    ? TABLE_HEADING
    : HEADING;
  let lines = [
    ...wrap(heading, width),
    ...messages.flatMap(({ code, text, link }, i) => [
      '',
      ...wrap(`${code}: ${text}`, width),
      // Once for reasons in a row that share it.
      ...(link === messages[i + 1]?.link ? [] : [link]),
    ]),
  ];
  return [
    `/* ${CODEMOD_MARKER}`,
    ...lines.map((line) => `${indent} *${line && ` ${line}`}`),
    `${indent} */`,
  ].join(newline);
}

function wrap(text: string, width: number): string[] {
  let lines: string[] = [];
  for (let word of text.split(' ')) {
    let line = lines.at(-1);
    if (line !== undefined && line.length + 1 + word.length <= width) {
      lines[lines.length - 1] = `${line} ${word}`;
    } else {
      lines.push(word);
    }
  }
  return lines;
}
