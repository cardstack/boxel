// `boxel_docs`: the skills that teach building in Boxel, on demand. With no
// input, the topic index, the server's own skill (`boxel-mcp`) first; with
// `topic`, one skill or one file of it, a page at a time; with `query`, the
// passages that match. It reads only the `docs` it is handed (`docs.ts`) and
// makes no realm call.

import type { Limits, McpCallReport, McpTool } from '../types.ts';
import type { Docs } from '../docs.ts';
import {
  appOnlySkillOf,
  docsTopics,
  OWN_SKILL_NAME,
  pagesOf,
  searchDocs,
  topicOf,
  topicPath,
} from '../docs.ts';
import { boundedResult } from '../limits.ts';
import { refusedResult, toolResult } from '../tool-results.ts';

export const DOCS_TOOL_NAME = 'boxel_docs';

// The most passages a query answers with.
export const MAX_PASSAGES = 10;

// The bytes of a result a topic's page leaves for the rest of it: the topic,
// its path, the page numbers and the hint.
const PAGE_OVERHEAD_BYTES = 2048;

export const docsTool: McpTool = {
  scope: 'boxel:read',
  differs:
    'No script call: the app hands its assistant the skills itself. Here you read them a topic at a time, or search them with `query`.',
  definition: {
    name: DOCS_TOOL_NAME,
    title: 'Read the Boxel docs',
    description:
      'How to build in Boxel: the skills that teach card JSON, card queries, ' +
      '`.gts` card definitions, themes and the rules of a workspace. Read ' +
      `topic \`${OWN_SKILL_NAME}\` before you write anything: it says how ` +
      "this connector's tools do what the skills show as scripts. With no " +
      "arguments, lists the topics. With `topic` (a skill's name, or the path " +
      'of a file a skill links to, such as `boxel/references/x.md`), returns ' +
      'its text; a long one comes in pages, so pass `page` for the next. With ' +
      '`query`, returns the passages that best match its words, each naming ' +
      'its topic.',
    inputSchema: {
      type: 'object',
      properties: {
        topic: {
          type: 'string',
          description:
            "A skill's name, or a file's path from the topic list's skills.",
        },
        page: {
          type: 'integer',
          minimum: 1,
          description: "The page of a topic's text, from 1. Only with `topic`.",
        },
        query: {
          type: 'string',
          description: 'Words to search the docs for.',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'Read the Boxel docs',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async call(args, _caller, report, { docs, limits }) {
    let { topic, page, query } = args;
    let unknown = Object.keys(args).filter(
      (key) => !['topic', 'page', 'query'].includes(key),
    );
    if (unknown.length > 0) {
      return invalid(
        report,
        `boxel_docs takes \`topic\`, \`page\` and \`query\`, not ${unknown.map((key) => `\`${key}\``).join(', ')}.`,
      );
    }
    if (topic !== undefined && typeof topic !== 'string') {
      return invalid(report, '`topic` must be a string.');
    }
    if (query !== undefined && typeof query !== 'string') {
      return invalid(report, '`query` must be a string.');
    }
    if (
      page !== undefined &&
      (typeof page !== 'number' || !Number.isInteger(page) || page < 1)
    ) {
      return invalid(report, '`page` must be a whole number from 1.');
    }
    if (topic !== undefined && query !== undefined) {
      return invalid(report, 'Pass `topic` or `query`, not both.');
    }
    if (page !== undefined && topic === undefined) {
      return invalid(report, '`page` goes with `topic`.');
    }
    if (topic !== undefined) {
      return readTopic(docs, topic, page ?? 1, report, limits);
    }
    if (query !== undefined) {
      return search(docs, query, report, limits);
    }
    return index(docs, report, limits);
  },
};

function index(docs: Docs, report: McpCallReport, limits: Limits) {
  let topics = docsTopics(docs);
  return boundedResult(
    {
      ...(docs.source !== undefined
        ? { source: docs.source }
        : {
            message:
              'The Boxel skills are not installed on this server, so only ' +
              "the connector's own topic is listed.",
          }),
      topics,
      next: `Read topic \`${OWN_SKILL_NAME}\` before you write, and the topic that fits the task with boxel_docs { topic }.`,
    },
    'topics',
    report,
    limits,
  );
}

function readTopic(
  docs: Docs,
  topic: string,
  page: number,
  report: McpCallReport,
  limits: Limits,
) {
  let path = topicPath(docs, topic);
  let text = path === undefined ? undefined : docs.files.get(path);
  if (path === undefined || text === undefined) {
    let appOnly = appOnlySkillOf(docs, topic);
    if (appOnly !== undefined) {
      let skill = `\`${appOnly}\` is a skill for the Boxel app's own assistant, which this connector does not serve.`;
      return refusedResult(
        {
          refused: 'not-found',
          message:
            topic.trim() === appOnly
              ? skill
              : `Topic \`${topic}\` is in \`${appOnly}\`. ${skill}`,
          next: `Read topic \`${OWN_SKILL_NAME}\` for what this connector's tools do instead, and which jobs have no tool here.`,
        },
        report,
      );
    }
    return refusedResult(
      {
        refused: 'not-found',
        message: `There is no topic \`${topic}\`.`,
        next: 'Call boxel_docs with no arguments for the topics, or with `query` to search them.',
      },
      report,
    );
  }
  let pages = pagesOf(text, limits.resultBytes - PAGE_OVERHEAD_BYTES);
  if (page > pages.length) {
    return invalid(
      report,
      `Topic \`${topic}\` has ${pages.length} page${pages.length === 1 ? '' : 's'}.`,
    );
  }
  let name = topicOf(docs, path);
  return toolResult({
    topic: name,
    path,
    page,
    pages: pages.length,
    text: pages[page - 1],
    ...(page < pages.length
      ? {
          next: `Call boxel_docs with topic \`${name}\` and page ${page + 1} for the rest.`,
        }
      : {}),
  });
}

function search(
  docs: Docs,
  query: string,
  report: McpCallReport,
  limits: Limits,
) {
  let passages = searchDocs(docs, query, MAX_PASSAGES);
  return boundedResult(
    {
      query,
      passages,
      next:
        passages.length > 0
          ? 'Read the whole of a topic with boxel_docs { topic }.'
          : 'Nothing matched. Try other words, or call boxel_docs with no arguments for the topics.',
    },
    'passages',
    report,
    limits,
  );
}

function invalid(report: McpCallReport, message: string) {
  return refusedResult({ refused: 'invalid-input', message }, report);
}
