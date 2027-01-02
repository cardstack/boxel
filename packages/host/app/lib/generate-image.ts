import { uint8ArrayToBase64 } from '@cardstack/runtime-common';
import { DEFAULT_IMAGE_GENERATION_LLM } from '@cardstack/runtime-common/matrix-constants';

const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
// Models that only make images, such as GPT Image, answer here and refuse the
// chat endpoint.
const OPENROUTER_IMAGES_URL = 'https://openrouter.ai/api/v1/images';

const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
};

export const IMAGE_EXTENSION_RE = /\.(png|jpe?g|webp|gif|svg|avif)$/i;

// Every extension `imageExtension` can return.
export const IMAGE_FILE_EXTENSIONS = [
  ...new Set(Object.values(IMAGE_EXTENSIONS)),
];

// The file extension for an image content type; png for one it does not know.
export function imageExtension(mimeType: string): string {
  return IMAGE_EXTENSIONS[mimeType] ?? 'png';
}

export interface GeneratedImage {
  mimeType: string;
  // The image content, without a `data:` URL prefix.
  base64: string;
}

type Send = (request: {
  url: string;
  requestBody: string;
}) => Promise<Response>;

interface ImageRequest {
  prompt: string;
  sourceImageDataUrl?: string;
  model?: string;
  // Such as `4:3`. Unset, the model chooses.
  aspectRatio?: string;
}

// The chat endpoint refuses an image-only model, at no cost, with a 404 whose
// message names the endpoint to use instead. Following it keeps a list of such
// models out of this code. It does upload the source image twice for one.
const IMAGE_ONLY_REFUSAL_RE =
  /Request forward failed: 404\b.*\/api\/v1\/images endpoint/s;

// Sends one image request to the model through the realm server's proxy, as
// `send` does it, and returns the first image in the answer. The request
// spends the user's credit whether or not an image comes back.
export async function generateImage(
  request: ImageRequest,
  send: Send,
): Promise<GeneratedImage> {
  let answer: any;
  try {
    answer = await postJSON(send, OPENROUTER_CHAT_URL, chatBody(request));
  } catch (error) {
    if (!IMAGE_ONLY_REFUSAL_RE.test((error as Error)?.message ?? '')) {
      throw error;
    }
    return await generateThroughImages(request, send);
  }
  // Read outside the `try`: this answer is paid for, so nothing in it may lead
  // to a second request.
  return imageFromChat(answer);
}

function imageReference(url: string) {
  return { type: 'image_url', image_url: { url } };
}

// A refusal reaches here in one of two ways: `send` throws it, or it returns
// a response that isn't ok, with the reason in its body. Both leave as an
// error that carries the reason.
async function postJSON(send: Send, url: string, body: object): Promise<any> {
  let response = await send({ url, requestBody: JSON.stringify(body) });
  if (!response.ok) {
    let reason = failureReason(await response.text().catch(() => ''));
    throw new Error(
      `Failed to generate an image: ${reason || response.statusText}`,
    );
  }
  return await response.json();
}

// The send-request-via-proxy tool wraps a failure as JSON, with the reason in
// `error` and again in `details`.
function failureReason(body: string): string {
  try {
    let { error } = JSON.parse(body);
    if (typeof error === 'string' && error) {
      return error;
    }
  } catch {
    // not JSON: the body is the reason
  }
  return body;
}

function chatBody({
  prompt,
  sourceImageDataUrl,
  model,
  aspectRatio,
}: ImageRequest) {
  return {
    model: model?.trim() || DEFAULT_IMAGE_GENERATION_LLM,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          ...(sourceImageDataUrl ? [imageReference(sourceImageDataUrl)] : []),
        ],
      },
    ],
    ...(aspectRatio ? { image_config: { aspect_ratio: aspectRatio } } : {}),
  };
}

function imageFromChat(responseData: any): GeneratedImage {
  let message = responseData.choices?.[0]?.message;
  let dataUrl: string | undefined = Array.isArray(message?.images)
    ? message.images
        .map((image: any) => image?.image_url?.url)
        .find(
          (url: unknown) =>
            typeof url === 'string' && url.startsWith('data:image/'),
        )
    : undefined;
  if (!dataUrl) {
    let detail =
      typeof message?.content === 'string' && message.content
        ? message.content
        : 'No image was generated in the response.';
    throw new Error(`Image generation failed: ${detail}`);
  }
  let commaIndex = dataUrl.indexOf(',');
  if (commaIndex === -1) {
    throw new Error(
      'Generated image data URL is malformed: missing comma separator.',
    );
  }
  let mimeMatch = dataUrl.slice(0, commaIndex).match(/^data:([^;]+);base64$/);
  if (!mimeMatch) {
    throw new Error(
      'Generated image data URL has an unrecognisable MIME type.',
    );
  }
  return { mimeType: mimeMatch[1], base64: dataUrl.slice(commaIndex + 1) };
}

async function generateThroughImages(
  { prompt, sourceImageDataUrl, model, aspectRatio }: ImageRequest,
  send: Send,
): Promise<GeneratedImage> {
  let responseData = await postJSON(send, OPENROUTER_IMAGES_URL, {
    model: model?.trim() || DEFAULT_IMAGE_GENERATION_LLM,
    prompt,
    ...(sourceImageDataUrl
      ? { input_references: [imageReference(sourceImageDataUrl)] }
      : {}),
    ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
  });
  let image = responseData.data?.[0];
  if (!image?.b64_json) {
    throw new Error(
      'Image generation failed: No image was generated in the response.',
    );
  }
  return {
    mimeType: image.media_type ?? 'image/png',
    base64: image.b64_json,
  };
}

// A source image as the data URL the model takes. A data URL is used as it
// is; any other URL is fetched with `fetchImage`.
export async function sourceImageDataUrl(
  url: string,
  fetchImage: (url: string) => Promise<Response>,
): Promise<string> {
  if (url.startsWith('data:image/')) {
    return url;
  }
  let response = await fetchImage(url);
  if (!response.ok) {
    throw new Error(
      `Failed to fetch source image ${url}: ${response.status} ${response.statusText}`,
    );
  }
  let contentType = response.headers.get('content-type') ?? 'image/png';
  let bytes = new Uint8Array(await response.arrayBuffer());
  return `data:${contentType};base64,${uint8ArrayToBase64(bytes)}`;
}
