import type { Scope } from '@babel/traverse';
import type * as t from '@babel/types';
//@ts-ignore no upstream types
import { _preprocess } from 'ember-source/ember-template-compiler/index.js';

import { unwrap, type ReaderContext } from './syntax.ts';
import type { ClassIR } from './types.ts';

// The parts of Glimmer's template syntax tree that lifting an icon reads.
interface TemplateNode {
  type: string;
  loc: {
    getStart(): { offset: number };
    getEnd(): { offset: number };
  };
  // TextNode
  chars?: string;
  // ElementNode
  tag?: string;
  blockParams?: string[];
  attributes?: (TemplateNode & { name: string })[];
  comments?: TemplateNode[];
  children?: TemplateNode[];
}

// The value of a `static icon`, or of the `icon` in an `enumField` config. A
// name the module binds is recorded as that name, whatever it is bound to:
// its markup is in the module's `icons` when it is a template-literal icon,
// and otherwise the resolver leaves it to the icon job. An imported name is a
// Ref. Anything else is a `non-literal-icon` marker over `member`.
export function readIcon(
  value: t.Node | null | undefined,
  member: t.Node,
  ctx: ReaderContext,
): NonNullable<ClassIR['icon']> {
  let node = value ? unwrap(value) : undefined;
  let ref = node && ctx.refOf(node);
  if (ref && ref.kind !== 'local') {
    return ref;
  }
  return node?.type === 'Identifier'
    ? { local: node.name }
    : ctx.marker('non-literal-icon', member);
}

const ATTRIBUTES = '...attributes';

// SVG's elements, in the case the HTML parser gives them, without
// `foreignObject`, `script` and `style`, whose content Glimmer and the HTML
// parser read differently. An icon with any other tag isn't lifted: an HTML tag
// such as `<span>` ends the `<svg>` when the HTML parser reads the markup back,
// and makes Glimmer throw.
const SVG_ELEMENTS = new Set(
  `a animate animateMotion animateTransform circle clipPath defs desc ellipse
  feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix
  feDiffuseLighting feDisplacementMap feDistantLight feDropShadow feFlood
  feFuncA feFuncB feFuncG feFuncR feGaussianBlur feImage feMerge feMergeNode
  feMorphology feOffset fePointLight feSpecularLighting feSpotLight feTile
  feTurbulence filter g image line linearGradient marker mask metadata mpath
  path pattern polygon polyline radialGradient rect set stop svg switch
  symbol text textPath title tspan use view`.split(/\s+/),
);

// The markup of a template-literal icon: a template that is one `<svg>` of
// static markup, as written, with `...attributes` and template comments
// removed. Undefined for any other template, whose markup only a render can
// tell: one that holds an expression, invokes a component, or has more than
// the `<svg>` at its root.
export function liftIcon(template: string, scope: Scope): string | undefined {
  if (!template.includes('<svg')) {
    return undefined;
  }
  // As Glimmer's tokenizer does, so the offsets it gives are into `source`.
  let source = template.replace(/\r\n?/g, '\n');
  let body: TemplateNode[];
  try {
    // `codemod` keeps entities as written.
    ({ body } = _preprocess(source, { mode: 'codemod' }));
  } catch (error) {
    if (error instanceof RangeError) {
      // Out of stack: the result would depend on the machine rather than the
      // bytes.
      throw error;
    }
    // Not a template the compiler accepts either.
    return undefined;
  }
  let roots = body.filter(
    (node) =>
      !node.type.endsWith('CommentStatement') &&
      !(node.type === 'TextNode' && node.chars!.trim() === ''),
  );
  let [svg] = roots;
  if (roots.length !== 1 || svg.tag !== 'svg') {
    return undefined;
  }

  let removals: [start: number, end: number][] = [];
  let pending = [svg];
  for (let node of pending) {
    if (node.type === 'MustacheCommentStatement') {
      removals.push([node.loc.getStart().offset, node.loc.getEnd().offset]);
    } else if (node.type === 'TextNode' && node.chars!.includes('<')) {
      // Glimmer reads all of a `title` as text, tags included; the HTML parser
      // reads the tags.
      return undefined;
    } else if (node.type === 'ElementNode') {
      if (!isStaticElement(node, scope)) {
        return undefined;
      }
      for (let attribute of node.attributes!) {
        if (attribute.name === ATTRIBUTES) {
          // The location of an attribute with no value runs on over the space
          // after it, which separates the attributes on either side. The
          // space before it goes instead.
          let start = attribute.loc.getStart().offset;
          let end = start + ATTRIBUTES.length;
          if (source.slice(end).trimStart().startsWith('=')) {
            // Glimmer ignores a value given to it, which would be left behind.
            return undefined;
          }
          removals.push([source.slice(0, start).trimEnd().length, end]);
        }
      }
      pending.push(...node.comments!, ...node.children!);
    }
  }

  let markup = '';
  let offset = svg.loc.getStart().offset;
  for (let [start, end] of removals.sort((a, b) => a[0] - b[0])) {
    markup += source.slice(offset, start);
    offset = end;
  }
  markup += source.slice(offset, svg.loc.getEnd().offset);
  // Every expression in a template, in whatever position, is written with
  // curlies, and so is an escaped `\{{`, which doesn't render as written.
  return markup.includes('{{') ? undefined : markup;
}

// An SVG element rather than a component. A lowercase tag is a component too
// when the module binds its name, as `import path from './path'` does
// `<path>`. What is inside a `desc` is HTML, where a self-closing tag as
// written doesn't close, so one that holds an element isn't static. The compiler
// refuses an `@` argument or block params on an element, though the parser
// doesn't.
function isStaticElement(node: TemplateNode, scope: Scope): boolean {
  let tag = node.tag!;
  return (
    SVG_ELEMENTS.has(tag) &&
    !scope.hasBinding(tag, true) &&
    !node.blockParams!.length &&
    !node.attributes!.some(({ name }) => name.startsWith('@')) &&
    !(
      tag === 'desc' &&
      node.children!.some((child) => child.type === 'ElementNode')
    )
  );
}
