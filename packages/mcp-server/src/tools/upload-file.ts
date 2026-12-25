// `boxel_upload_file`: stores one file in a workspace, from base64 the model
// sends, a public URL, or a file the user attached in ChatGPT
// (`openai/fileParams`). A thin wrapper over `RealmAccess.writeBinary`
// through the write core (ADR 070), which refuses a path no write names and a
// file over the realm's limit, saves, and checks the write. A URL is
// downloaded through the `downloads` the tool is handed, and only by the write
// itself, once the realm reads the body (`WriteBinaryInput.open`): nothing is
// fetched for a write the write core or the realm refuses before then, which
// a realm's permissions and policy do (a policy judges a `.json` file after
// reading it), and the download streams into the realm rather than being
// held here.
//
// A retry is safe: the same bytes to the same path leave the same state (W5).

import type { Downloads, McpTool } from '../types.ts';
import {
  BodyRefused,
  isRealmRefusal,
  type Outcome,
  type RealmRefusal,
} from '../realm-access.ts';
import { refusedResult } from '../tool-results.ts';
import { isHttpURL } from '../paths.ts';
import {
  fileLimitFor,
  saveThenCheck,
  writeTargets,
  writeTimedOut,
} from '../write-core.ts';

export const UPLOAD_FILE_TOOL_NAME = 'boxel_upload_file';

const MiB = 1024 * 1024;

// The most bytes a call sends inline: the base64 of 2 MiB is about 2.8 MB of
// text, within the body `/mcp` reads (4 MiB).
export const INLINE_MAX_BYTES = 2 * MiB;

// The most bytes a call fetches from a URL, before the realm's own limit for
// the file's kind, which is lower for most files (W9).
export const URL_MAX_BYTES = 10 * MiB;

// How long a download may take, so the save always ends well within the
// call's time limit.
export const DOWNLOAD_TIMEOUT_MS = 20_000;

type Source = { content: string } | { url: string; attached: boolean };

interface UploadInput {
  workspace: string;
  path: string;
  source: Source;
}

export const uploadFileTool: McpTool = {
  scope: 'boxel:write',
  replaces: ['fs.writeBytes', 'fs.download'],
  differs:
    `Stores one binary file from base64 (up to ${INLINE_MAX_BYTES / MiB} MB), a public https URL (up to ${URL_MAX_BYTES / MiB} MB) or a file the user attached. ` +
    'Unlike both runner calls, it replaces a file already at the path, so check first if you mean to create one.',
  definition: {
    name: UPLOAD_FILE_TOOL_NAME,
    title: 'Upload a file',
    description:
      'Stores one file in a workspace at `path`: an image, audio, video, ' +
      'PDF or other binary file. Give exactly one of `content` (base64, up ' +
      'to 2 MB), `url` (a public https URL, up to 10 MB) or `file` (a file ' +
      'the user attached). It replaces a file ' +
      "already at `path`. The workspace's limits: 5 MB a file, 20 MB for " +
      'audio, 50 MB for video. It answers what was `saved`, then how its ' +
      'check went (`checks`); when `checks` is `pending`, call `boxel_check` ' +
      'with its writeId. Safe to retry: the same bytes to the same path ' +
      'leave the same state. Read `boxel_docs` topic `boxel-mcp` before the ' +
      'first write.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          minLength: 1,
          description:
            'The URL of the workspace, as `boxel_list_workspaces` gives it.',
        },
        path: {
          type: 'string',
          minLength: 1,
          description:
            "The file's path in the workspace, with its extension, such as `images/logo.png`.",
        },
        content: {
          type: 'string',
          description: "The file's bytes as base64, up to 2 MB of bytes.",
        },
        url: {
          type: 'string',
          description:
            'A public https URL to fetch the file from, up to 10 MB. Fetched with no credentials.',
        },
        file: {
          type: 'object',
          description: 'A file the user attached.',
          properties: {
            download_url: { type: 'string' },
            file_id: { type: 'string' },
            mime_type: { type: 'string' },
            file_name: { type: 'string' },
          },
          required: ['download_url', 'file_id'],
          additionalProperties: false,
        },
      },
      required: ['workspace', 'path'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Upload a file',
      readOnlyHint: false,
      // It replaces a file already at the path.
      destructiveHint: true,
      idempotentHint: true,
      // It fetches the URL it is given.
      openWorldHint: true,
    },
    // ChatGPT fills `file` with a file the user attached; other clients
    // ignore it.
    _meta: { 'openai/fileParams': ['file'] },
  },
  async call(args, caller, report, context) {
    let input = inputOf(args);
    if (isRealmRefusal(input)) {
      return refusedResult(input, report);
    }
    let { workspace, path, source } = input;
    // The write core checks the path again when it saves; asking first means
    // nothing is fetched for a path it would refuse.
    let targets = writeTargets(workspace, [{ path }]);
    if (isRealmRefusal(targets)) {
      return refusedResult(targets, report);
    }
    let body:
      | { bytes: Uint8Array }
      | { open: () => Promise<Outcome<ReadableStream<Uint8Array>>> };
    // A download's size isn't known until the realm reads it: its cap holds
    // it to the path's limit, and the realm counts it as it stores it.
    let size = 0;
    // A refusal of the download, which the realm passes on: nothing was
    // written, so the model isn't told the write may have landed.
    let refusedBody: RealmRefusal | undefined;
    if ('content' in source) {
      let bytes = decoded(source.content);
      if (isRealmRefusal(bytes)) {
        return refusedResult(bytes, report);
      }
      body = { bytes };
      size = bytes.byteLength;
    } else if (context.downloads) {
      body = {
        open: opener(
          context.downloads,
          source,
          path,
          Math.min(
            URL_MAX_BYTES,
            fileLimitFor(path, context.limits.writeBytes),
          ),
          (refusal) => (refusedBody = refusal),
        ),
      };
    } else {
      return refusedResult(
        {
          refused: 'not-implemented',
          message: 'This server does not fetch files by URL.',
          next: "Send the file's bytes as base64 in content instead.",
        },
        report,
      );
    }
    return saveThenCheck(context, caller, report, {
      workspace,
      kind: 'source',
      files: [{ path, bytes: size }],
      async save(writeId, [url]) {
        let written = await context.realmAccess.writeBinary(
          {
            url,
            // The realm stores the file under the media type its name
            // implies.
            contentType: 'application/octet-stream',
            ...body,
            writeId,
          },
          caller,
        );
        if (isRealmRefusal(written)) {
          return written === refusedBody
            ? { nothingWritten: written }
            : written;
        }
        return [
          { path, ...(written.version ? { etag: written.version } : {}) },
        ];
      },
    });
  },
  timedOut: writeTimedOut,
};

function inputOf(args: Record<string, unknown>): UploadInput | RealmRefusal {
  let { workspace, path, content, url, file, ...rest } = args;
  let invalid = (message: string): RealmRefusal => ({
    refused: 'invalid-input',
    message,
  });
  if (Object.keys(rest).length > 0) {
    return invalid(`Unknown arguments: ${Object.keys(rest).join(', ')}.`);
  }
  if (typeof workspace !== 'string' || workspace.length === 0) {
    return invalid('workspace must be the URL of the workspace to write to.');
  }
  if (typeof path !== 'string' || path.length === 0) {
    return invalid("path must be the file's path in the workspace.");
  }
  let given = [content, url, file].filter((value) => value !== undefined);
  if (given.length !== 1) {
    return invalid('Give exactly one of content, url or file.');
  }
  if (content !== undefined) {
    if (typeof content !== 'string') {
      return invalid("content must be the file's bytes as base64.");
    }
    return { workspace, path, source: { content } };
  }
  if (url !== undefined) {
    if (typeof url !== 'string' || !isHttpURL(url)) {
      return invalid('url must be an https URL.');
    }
    return { workspace, path, source: { url, attached: false } };
  }
  let downloadURL =
    typeof file === 'object' && file !== null
      ? (file as Record<string, unknown>).download_url
      : undefined;
  if (typeof downloadURL !== 'string' || !isHttpURL(downloadURL)) {
    return invalid('file must be an attached file with its download_url.');
  }
  return { workspace, path, source: { url: downloadURL, attached: true } };
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

// The bytes of `content`, base64 with or without a `data:` URL's prefix and
// line breaks, or its refusal: not base64, or more than `INLINE_MAX_BYTES`,
// which is refused before it is decoded.
function decoded(content: string): Uint8Array | RealmRefusal {
  let text = content.replace(/^data:[^,]*;base64,/i, '').replace(/\s+/g, '');
  if (text.length % 4 !== 0 || !BASE64.test(text)) {
    return {
      refused: 'invalid-input',
      message: 'content is not base64.',
      next: "Send the file's bytes as standard base64, or give its url instead.",
    };
  }
  let padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  let size = (text.length / 4) * 3 - padding;
  if (size > INLINE_MAX_BYTES) {
    return {
      refused: 'invalid-input',
      message: `content is ${size} bytes, over the ${INLINE_MAX_BYTES} bytes a call sends inline.`,
      next: 'Give a public https url for the file instead, which may be up to 10 MB.',
    };
  }
  return new Uint8Array(Buffer.from(text, 'base64'));
}

// How the write opens the file at the source's URL: its download, held to
// `maxBytes`, or the refusal of it, each refusal, at opening or partway
// through, saying what to do next. A web page is refused for a path that
// isn't one: a share link that answers its page instead of the file would
// otherwise be stored as the file. An attached file's URL is never named in
// an answer: it lets anyone holding it read the file.
function opener(
  downloads: Downloads,
  source: { url: string; attached: boolean },
  path: string,
  maxBytes: number,
  refused: (refusal: RealmRefusal) => void,
): () => Promise<Outcome<ReadableStream<Uint8Array>>> {
  let explained = (refusal: RealmRefusal): RealmRefusal => {
    let answer = {
      ...refusal,
      next:
        refusal.next ??
        (refusal.refused === 'unavailable'
          ? 'Nothing was written; try again, or send the bytes as base64 in content.'
          : source.attached
            ? 'Nothing was written; ask the user to attach the file again.'
            : `Nothing was written; give a public https URL that serves the file, at most ${maxBytes} bytes.`),
    };
    refused(answer);
    return answer;
  };
  return async () => {
    let opened = await downloads.open({
      url: source.url,
      maxBytes,
      timeoutMs: DOWNLOAD_TIMEOUT_MS,
    });
    if (isRealmRefusal(opened)) {
      return explained(opened);
    }
    if (isWebPage(opened.contentType) && !/\.html?$/i.test(path)) {
      await opened.stream.cancel().catch(() => undefined);
      return explained({
        refused: 'invalid-input',
        message: 'The URL answered a web page, not the file.',
        next: 'Nothing was written; give a direct link to the file itself, not a page that shows it.',
      });
    }
    return explainedStream(opened.stream, explained);
  };
}

function isWebPage(contentType: string | undefined): boolean {
  let type = contentType?.split(';')[0].trim().toLowerCase();
  return type === 'text/html' || type === 'application/xhtml+xml';
}

// `stream`, with a refusal it errors with partway through explained.
function explainedStream(
  stream: ReadableStream<Uint8Array>,
  explained: (refusal: RealmRefusal) => RealmRefusal,
): ReadableStream<Uint8Array> {
  let reader = stream.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        let read = await reader.read();
        if (read.done) {
          controller.close();
        } else {
          controller.enqueue(read.value);
        }
      } catch (error) {
        controller.error(
          error instanceof BodyRefused
            ? new BodyRefused(explained(error.refusal))
            : error,
        );
      }
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
}
