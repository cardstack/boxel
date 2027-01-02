import { module, test } from 'qunit';

import { generateImage } from '@cardstack/host/lib/generate-image';

const CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
const IMAGES_URL = 'https://openrouter.ai/api/v1/images';
const REFUSAL = JSON.stringify({
  error: {
    message:
      'test/image-only is an image generation model and cannot be used with the chat/completions endpoint. Use the /api/v1/images endpoint instead.',
    code: 404,
  },
});

const json = (body: object) => new Response(JSON.stringify(body));

// How the send-request-via-proxy tool returns a request that failed.
const wrapped = (status: number, reason: string) => {
  let error = `Request forward failed: ${status} - ${reason}`;
  return new Response(JSON.stringify({ error, details: `Error: ${error}` }), {
    status: 500,
  });
};

// Answers each request in turn, and records what was sent.
function sender(...answers: (() => Response)[]) {
  let sent: { url: string; body: any }[] = [];
  return {
    sent,
    send: async ({
      url,
      requestBody,
    }: {
      url: string;
      requestBody: string;
    }) => {
      sent.push({ url, body: JSON.parse(requestBody) });
      return answers[sent.length - 1]();
    },
  };
}

module('Unit | generate-image', function () {
  test('a model that answers chat gets one request, with the aspect ratio', async function (assert) {
    let { sent, send } = sender(() =>
      json({
        choices: [
          {
            message: {
              images: [{ image_url: { url: 'data:image/jpeg;base64,AAAA' } }],
            },
          },
        ],
      }),
    );

    let image = await generateImage(
      { prompt: 'a dot', model: 'test/chat', aspectRatio: '4:3' },
      send,
    );

    assert.deepEqual(image, { mimeType: 'image/jpeg', base64: 'AAAA' });
    assert.deepEqual(
      sent.map(({ url }) => url),
      [CHAT_URL],
    );
    assert.deepEqual(sent[0].body.image_config, { aspect_ratio: '4:3' });
  });

  // `realm.images.generate` sends through a function that throws a refusal;
  // `generate-thumbnail` sends through a tool that returns it as a response.
  for (let [how, refuse] of [
    [
      'thrown',
      () => {
        throw new Error(`Request forward failed: 404 - ${REFUSAL}`);
      },
    ],
    ['returned', () => wrapped(404, REFUSAL)],
  ] as [string, () => Response][]) {
    test(`an image-only model is asked through the images endpoint when its refusal is ${how}`, async function (assert) {
      let { sent, send } = sender(refuse, () =>
        json({ data: [{ b64_json: 'BBBB', media_type: 'image/webp' }] }),
      );

      let image = await generateImage(
        {
          prompt: 'a dot',
          sourceImageDataUrl: 'data:image/png;base64,CCCC',
          model: 'test/image-only',
          aspectRatio: '4:3',
        },
        send,
      );

      assert.deepEqual(image, { mimeType: 'image/webp', base64: 'BBBB' });
      assert.deepEqual(
        sent.map(({ url }) => url),
        [CHAT_URL, IMAGES_URL],
      );
      assert.deepEqual(sent[1].body, {
        model: 'test/image-only',
        prompt: 'a dot',
        input_references: [
          {
            type: 'image_url',
            image_url: { url: 'data:image/png;base64,CCCC' },
          },
        ],
        aspect_ratio: '4:3',
      });
    });
  }

  test('any other failure is reported with its reason, and not sent again', async function (assert) {
    let { sent, send } = sender(
      () => new Response('test/none is not a valid model ID', { status: 400 }),
    );

    await assert.rejects(
      generateImage({ prompt: 'a dot', model: 'test/none' }, send),
      /test\/none is not a valid model ID/,
    );
    assert.strictEqual(sent.length, 1);
  });

  test('a paid answer that mentions the images endpoint is not sent again', async function (assert) {
    let { sent, send } = sender(() =>
      json({ choices: [{ message: { content: REFUSAL } }] }),
    );

    await assert.rejects(
      generateImage({ prompt: 'a dot', model: 'test/chat' }, send),
      /Image generation failed: .*images endpoint/,
    );
    assert.strictEqual(sent.length, 1);
  });

  test('a refusal other than a 404 is not sent again, whatever it says', async function (assert) {
    let { sent, send } = sender(() => wrapped(403, REFUSAL));

    await assert.rejects(
      generateImage({ prompt: 'a dot', model: 'test/chat' }, send),
      /Request forward failed: 403/,
    );
    assert.strictEqual(sent.length, 1);
  });

  test('a refusal by the images endpoint is reported once, without its JSON wrapper', async function (assert) {
    let reason = `Endpoint ${IMAGES_URL} is not whitelisted.`;
    let { sent, send } = sender(
      () => wrapped(404, REFUSAL),
      () => wrapped(400, reason),
    );

    await assert.rejects(
      generateImage({ prompt: 'a dot', model: 'test/image-only' }, send),
      (error: Error) =>
        error.message ===
        `Failed to generate an image: Request forward failed: 400 - ${reason}`,
    );
    assert.strictEqual(sent.length, 2);
  });
});
