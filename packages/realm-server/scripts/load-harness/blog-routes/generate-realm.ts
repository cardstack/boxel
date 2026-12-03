#!/usr/bin/env node
// Writes a blog-sized realm whose `realm.json` declares one host route of
// each dynamic form, and a manifest of request paths for `run-routes.ts`.
//
//   node generate-realm.ts --out ./blog-realm --posts 2000
//
// The realm holds posts, authors, tags and pages. Its routes, in order:
//
//   /                        fixed card (home)
//   /about                   fixed card (a page)
//   /featured/1 …            fixed cards: a few posts, authors and tags,
//   /editors/1 …             so each dynamic route has a fixed route that
//   /topics/1 …              serves the same type of card to compare with
//   /authors/:author_id      card id template, one load by id
//   /posts/:slug             field match on a published post, one search
//   /by/:author/:post        a field match nested in a field match, a search
//                            per level and a membership check
//   /:slug                   three siblings that share the pattern, tried in
//                            order: a page, then a tag, then a published post
//
// So `/<page>` resolves on the first sibling, `/<tag>` after one miss,
// `/<post>` after two, and a path that names nothing misses all three.
//
// Post files have generated names (`BlogPost/post-0001.json`), as cards the
// app creates do; their readable address comes from the `slug` field. Author
// files are named by their slug, so a card id template can address them.
//
// Every value comes from the post index, so two runs with the same flags
// write the same files.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgsOrExit } from '../lib/common.ts';

let args = parseArgsOrExit(process.argv.slice(2), {
  out: '',
  posts: 2000,
  authors: 25,
  tags: 60,
  // One post in this many is a draft, which the post routes' `where` leaves
  // out.
  draftEvery: 10,
  // Tags per post.
  tagsPerPost: 3,
  // Where the manifest is written; defaults to `<out>.manifest.json`, beside
  // the realm rather than in it, so it isn't pushed.
  manifest: '',
});

if (!args.out) {
  console.error('--out <directory> is required');
  process.exit(1);
}

const WORDS = [
  'alpine',
  'basalt',
  'cedar',
  'delta',
  'ember',
  'fjord',
  'granite',
  'harbor',
  'island',
  'juniper',
  'kestrel',
  'lagoon',
  'meadow',
  'nectar',
  'orchard',
  'prairie',
  'quarry',
  'ridge',
  'summit',
  'tundra',
  'upland',
  'valley',
  'willow',
  'yonder',
  'zephyr',
  'aurora',
  'boulder',
  'canyon',
  'dune',
  'estuary',
];

const PAGES = ['about', 'contact', 'colophon', 'newsletter', 'uses', 'now'];

const SITE_MODULE_PREFIX = '../';

let out = resolve(args.out);
let manifestPath = resolve(args.manifest || `${out}.manifest.json`);

function word(n: number): string {
  return WORDS[n % WORDS.length];
}

function pad(n: number, width = 4): string {
  return String(n).padStart(width, '0');
}

function write(path: string, content: string | object): void {
  let full = join(out, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(
    full,
    typeof content === 'string'
      ? content
      : `${JSON.stringify(content, null, 2)}\n`,
  );
}

function cardDoc(
  module: string,
  name: string,
  attributes: Record<string, unknown>,
  relationships?: Record<string, unknown>,
): object {
  return {
    data: {
      type: 'card',
      attributes,
      ...(relationships ? { relationships } : {}),
      meta: { adoptsFrom: { module, name } },
    },
  };
}

// Card definitions. Small on purpose: the measurement is the routing, not
// the render.
write(
  'author.gts',
  `import { CardDef, field, contains } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';

export class Author extends CardDef {
  static displayName = 'Author';
  @field slug = contains(StringField);
  @field name = contains(StringField);
}
`,
);
write(
  'tag.gts',
  `import { CardDef, field, contains } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';

export class Tag extends CardDef {
  static displayName = 'Tag';
  @field slug = contains(StringField);
  @field name = contains(StringField);
}
`,
);
write(
  'page.gts',
  `import { CardDef, field, contains } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import TextAreaField from '@cardstack/base/text-area';

export class Page extends CardDef {
  static displayName = 'Page';
  @field slug = contains(StringField);
  @field body = contains(TextAreaField);
}
`,
);
write(
  'blog-post.gts',
  `import {
  CardDef,
  field,
  contains,
  linksTo,
  linksToMany,
} from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import TextAreaField from '@cardstack/base/text-area';
import { Author } from './author';
import { Tag } from './tag';

export class BlogPost extends CardDef {
  static displayName = 'Blog Post';
  @field slug = contains(StringField);
  @field status = contains(StringField);
  @field body = contains(TextAreaField);
  @field author = linksTo(() => Author);
  @field tags = linksToMany(() => Tag);
}
`,
);

let authors: string[] = [];
for (let i = 0; i < args.authors; i++) {
  let slug = `${word(i)}-${word(i * 7 + 3)}-${pad(i, 2)}`;
  authors.push(slug);
  write(
    `Author/${slug}.json`,
    cardDoc(`${SITE_MODULE_PREFIX}author`, 'Author', {
      slug,
      name: `Author ${slug}`,
      cardInfo: { name: `Author ${slug}` },
    }),
  );
}

let tags: string[] = [];
for (let i = 0; i < args.tags; i++) {
  let slug = `tag-${word(i * 3)}-${pad(i, 2)}`;
  tags.push(slug);
  write(
    `Tag/${slug}.json`,
    cardDoc(`${SITE_MODULE_PREFIX}tag`, 'Tag', {
      slug,
      name: `Tag ${slug}`,
      cardInfo: { name: `Tag ${slug}` },
    }),
  );
}

for (let slug of PAGES) {
  write(
    `Page/${slug}.json`,
    cardDoc(`${SITE_MODULE_PREFIX}page`, 'Page', {
      slug,
      body: `The ${slug} page.`,
      cardInfo: { name: slug },
    }),
  );
}

write(
  'home.json',
  cardDoc('@cardstack/base/card-api', 'CardDef', {
    cardInfo: { name: 'Blog home' },
  }),
);

interface Post {
  slug: string;
  author: string;
  published: boolean;
}
let posts: Post[] = [];
for (let i = 0; i < args.posts; i++) {
  let slug = `${word(i)}-${word(i * 11 + 5)}-notes-${pad(i)}`;
  let author = authors[i % authors.length];
  let published = (i + 1) % args.draftEvery !== 0;
  posts.push({ slug, author, published });
  let relationships: Record<string, unknown> = {
    author: { links: { self: `../Author/${author}` } },
  };
  for (let t = 0; t < args.tagsPerPost; t++) {
    relationships[`tags.${t}`] = {
      links: { self: `../Tag/${tags[(i * 7 + t * 13) % tags.length]}` },
    };
  }
  write(
    `BlogPost/post-${pad(i)}.json`,
    cardDoc(
      `${SITE_MODULE_PREFIX}blog-post`,
      'BlogPost',
      {
        slug,
        status: published ? 'published' : 'draft',
        body: `Post ${i} by ${author}. `.repeat(20),
        cardInfo: { name: `Notes ${i}` },
      },
      relationships,
    ),
  );
}

// Fixed routes per card type, the baseline each dynamic route is read
// against.
const FIXED_PER_TYPE = 5;
let fixedRoutes: { path: string; instance: string; type: string }[] = [
  { path: '/about', instance: './Page/about', type: 'page' },
];
for (let i = 0; i < FIXED_PER_TYPE; i++) {
  fixedRoutes.push(
    {
      path: `/featured/${i + 1}`,
      instance: `./BlogPost/post-${pad(i * 9)}`,
      type: 'post',
    },
    {
      path: `/editors/${i + 1}`,
      instance: `./Author/${authors[i % authors.length]}`,
      type: 'author',
    },
    {
      path: `/topics/${i + 1}`,
      instance: `./Tag/${tags[i % tags.length]}`,
      type: 'tag',
    },
  );
}
const fixedPaths = (type: string) =>
  fixedRoutes.filter((r) => r.type === type).map((r) => r.path);

const PUBLISHED = { eq: { status: 'published' } };
const POST_TYPE = { module: './blog-post', name: 'BlogPost' };

write(
  'realm.json',
  cardDoc(
    '@cardstack/base/realm-config',
    'RealmConfig',
    {
      cardInfo: { name: 'Blog route bench' },
      hostRoutingRules: [
        { path: '/', name: 'home' },
        ...fixedRoutes.map(({ path }) => ({ path })),
        {
          path: '/authors/:author_id',
          name: 'author',
          card: './Author/:author_id',
        },
        {
          path: '/posts/:slug',
          name: 'post',
          type: POST_TYPE,
          where: PUBLISHED,
          match: { slug: ':slug' },
        },
        {
          path: '/by/:author_slug',
          name: 'author-by-slug',
          type: { module: './author', name: 'Author' },
          match: { slug: ':author_slug' },
          routes: [
            {
              path: '/:post_slug',
              name: 'author-post',
              type: POST_TYPE,
              parent: 'author',
              where: PUBLISHED,
              match: { slug: ':post_slug' },
            },
          ],
        },
        {
          path: '/:page_slug',
          name: 'page',
          type: { module: './page', name: 'Page' },
          match: { slug: ':page_slug' },
        },
        {
          path: '/:tag_slug',
          name: 'tag',
          type: { module: './tag', name: 'Tag' },
          match: { slug: ':tag_slug' },
        },
        {
          path: '/:post_slug',
          name: 'post-short',
          type: POST_TYPE,
          where: PUBLISHED,
          match: { slug: ':post_slug' },
        },
      ],
    },
    {
      'hostRoutingRules.0.instance': { links: { self: './home' } },
      ...Object.fromEntries(
        fixedRoutes.map(({ instance }, i) => [
          `hostRoutingRules.${i + 1}.instance`,
          { links: { self: instance } },
        ]),
      ),
    },
  ),
);

// The request paths for each scenario, with the status a correct answer
// has, and the fixed-route scenario serving the same type of card that it is
// read against. Every published post, author and tag is listed, so a run can
// spread its requests over the whole realm rather than repeat a few paths.
let published = posts.filter((p) => p.published);
let otherPages = PAGES.filter((p) => p !== 'about');
let manifest = {
  generatedWith: {
    posts: args.posts,
    authors: args.authors,
    tags: args.tags,
    draftEvery: args.draftEvery,
    tagsPerPost: args.tagsPerPost,
  },
  scenarios: {
    'fixed-page': {
      describe: 'fixed route to a page, no lookup',
      expect: 200,
      paths: fixedPaths('page'),
    },
    'fixed-post': {
      describe: 'fixed routes to posts, no lookup',
      expect: 200,
      paths: fixedPaths('post'),
    },
    'fixed-author': {
      describe: 'fixed routes to authors, no lookup',
      expect: 200,
      paths: fixedPaths('author'),
    },
    'fixed-tag': {
      describe: 'fixed routes to tags, no lookup',
      expect: 200,
      paths: fixedPaths('tag'),
    },
    'card-id-template': {
      describe: '`/authors/:author_id`: one load by id',
      baseline: 'fixed-author',
      expect: 200,
      paths: authors.map((a) => `/authors/${a}`),
    },
    'field-match': {
      baseline: 'fixed-post',
      describe: '`/posts/:slug`: one indexed search',
      expect: 200,
      paths: published.map((p) => `/posts/${p.slug}`),
    },
    nested: {
      baseline: 'fixed-post',
      describe:
        '`/by/:author/:post`: a search per level and a membership check',
      expect: 200,
      paths: published.map((p) => `/by/${p.author}/${p.slug}`),
    },
    'sibling-first': {
      baseline: 'fixed-page',
      describe: '`/:slug` resolved by the first sibling (a page)',
      expect: 200,
      paths: otherPages.map((p) => `/${p}`),
    },
    'fall-through-1': {
      baseline: 'fixed-tag',
      describe: '`/:slug` resolved after one sibling missed (a tag)',
      expect: 200,
      paths: tags.map((t) => `/${t}`),
    },
    'fall-through-2': {
      baseline: 'fixed-post',
      describe: '`/:slug` resolved after two siblings missed (a post)',
      expect: 200,
      paths: published.map((p) => `/${p.slug}`),
    },
    'miss-all': {
      baseline: 'fixed-page',
      describe: '`/:slug` that no sibling resolves: three searches, a 404',
      expect: 404,
      paths: Array.from({ length: 200 }, (_, i) => `/no-such-${pad(i)}`),
    },
  },
};
mkdirSync(dirname(manifestPath), { recursive: true });
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

console.log(
  `Wrote ${args.posts} posts (${published.length} published), ` +
    `${args.authors} authors, ${args.tags} tags, ${PAGES.length} pages to ${out}`,
);
console.log(`Wrote the request manifest to ${manifestPath}`);
