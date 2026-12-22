import { module, test } from 'qunit';

import type { RenderError } from '@cardstack/runtime-common';

import {
  authErrorEventMiddleware,
  createAuthErrorGuard,
} from '@cardstack/host/utils/auth-error-guard';
import { buildFileExtractError } from '@cardstack/host/utils/file-extract-runner';
import {
  coerceRenderError,
  normalizeRenderError,
} from '@cardstack/host/utils/render-error';

module('Unit | render-error', function () {
  test('coerces missing authorization header message', function (assert) {
    let renderError: RenderError = {
      type: 'instance-error',
      error: {
        status: 401,
        title: 'Unauthorized',
        message: 'Request failed: Missing Authorization header',
        additionalErrors: null,
      },
    };

    let normalized = normalizeRenderError(renderError);

    assert.strictEqual(
      normalized.error.message,
      'Request failed: No authorized access - 401',
      'authorization header message is replaced',
    );
    assert.strictEqual(
      renderError.error.message,
      'Request failed: Missing Authorization header',
      'input object is not mutated',
    );
  });

  test('a missing card instance is reported as the .json file backing it', function (assert) {
    let renderError: RenderError = {
      type: 'instance-error',
      error: {
        status: 404,
        title: 'Not Found',
        message: 'missing file http://test-realm/test/Widget/w-1',
        additionalErrors: null,
      },
    };

    let normalized = normalizeRenderError(renderError);

    assert.strictEqual(
      normalized.error.id,
      'http://test-realm/test/Widget/w-1.json',
      'an extensionless instance id resolves to the file the realm serves it from',
    );
    assert.strictEqual(
      normalized.error.message,
      'missing file http://test-realm/test/Widget/w-1.json',
      'the message names that file',
    );
    assert.strictEqual(
      normalized.error.title,
      'Link Not Found',
      'the error is titled as a missing link',
    );
  });

  test('a missing file keeps its own path', function (assert) {
    let renderError: RenderError = {
      type: 'instance-error',
      error: {
        status: 404,
        title: 'Not Found',
        message: 'missing file http://test-realm/test/images/photo.jpg',
        additionalErrors: null,
      },
    };

    let normalized = normalizeRenderError(renderError);

    assert.strictEqual(
      normalized.error.id,
      'http://test-realm/test/images/photo.jpg',
      'a reference that already names a file is reported as that file',
    );
    assert.strictEqual(
      normalized.error.message,
      'missing file http://test-realm/test/images/photo.jpg',
      'the message names the file the realm is missing, not a .json path it has never held',
    );
  });

  test('a card id containing a dot still resolves to its .json file', function (assert) {
    let renderError: RenderError = {
      type: 'instance-error',
      error: {
        status: 404,
        title: 'Not Found',
        message:
          'missing file http://test-realm/test/ModelConfiguration/claude-sonnet-4.6',
        additionalErrors: null,
      },
    };

    let normalized = normalizeRenderError(renderError);

    // `.6` is not a registered file extension, so the dot belongs to the id
    // rather than naming a file. Reading it as an extension would point the
    // error — and the dep invalidation watches — at a path no row is keyed on.
    assert.strictEqual(
      normalized.error.id,
      'http://test-realm/test/ModelConfiguration/claude-sonnet-4.6.json',
      'a dotted card id resolves to the file its row is keyed on',
    );
    assert.strictEqual(
      normalized.error.message,
      'missing file http://test-realm/test/ModelConfiguration/claude-sonnet-4.6.json',
      'the message names that file',
    );
  });

  test('a module reference keeps its executable extension', function (assert) {
    let renderError: RenderError = {
      type: 'instance-error',
      error: {
        status: 404,
        title: 'Not Found',
        message: 'missing file http://test-realm/test/post.gts',
        additionalErrors: null,
      },
    };

    let normalized = normalizeRenderError(renderError);

    assert.strictEqual(
      normalized.error.id,
      'http://test-realm/test/post.gts',
      'a module is served under its own extension, so it names its own file',
    );
  });

  test('a gateway failure survives normalization untouched', function (assert) {
    // The gateway-failure classifier keys on the `gatewayFailure` marker the
    // fetch boundary stamps, so that marker has to reach the row unchanged —
    // a normalization pass that dropped it would make the whole classification
    // silently inert, the same inert-verdict mode the write side hit once. The
    // status has to survive too, for the human-facing detail. Normalization
    // only rewrites 404 (missing-link) and the auth-message case, but nothing
    // else pins either field passing through.
    let renderError: RenderError = {
      type: 'instance-error',
      error: {
        status: 502,
        title: 'Bad Gateway',
        message:
          'Gateway or network failure while fetching the card document for http://test-realm/test/mango.json',
        gatewayFailure: true,
        additionalErrors: null,
      },
    };

    let normalized = normalizeRenderError(renderError);

    assert.true(
      normalized.error.gatewayFailure,
      'the marker the classifier keys on is not dropped',
    );
    assert.strictEqual(
      normalized.error.status,
      502,
      'the gateway status is not rewritten',
    );
    assert.strictEqual(
      normalized.error.message,
      'Gateway or network failure while fetching the card document for http://test-realm/test/mango.json',
      'a gateway failure is not treated as a missing link, so its message stands',
    );
  });

  test('a fetch refused for an expired session reaches the render error marked as such', async function (assert) {
    // The indexer keeps a card's last good row over a failure of the render's
    // own session, and tells one by this marker. It has to survive every step
    // from the response the render's fetch met to the error the page reports.
    let target = new EventTarget();
    let guard = createAuthErrorGuard(target);
    guard.register();
    let error: unknown;
    try {
      await guard.race(() =>
        authErrorEventMiddleware(target)(
          new Request('http://test-realm/test/schema/person'),
          async () => new Response('Token expired', { status: 401 }),
        ),
      );
    } catch (e) {
      error = e;
    } finally {
      guard.unregister();
    }

    let normalized = normalizeRenderError(coerceRenderError(error)!);

    assert.true(normalized.error.sessionExpired);
    assert.strictEqual(normalized.error.status, 401);
    assert.strictEqual(
      normalized.error.message,
      'unable to fetch http://test-realm/test/schema/person: Token expired',
    );

    // As the page hands a file extract's error to the prerender server.
    let extractError = JSON.parse(
      JSON.stringify(
        buildFileExtractError('http://test-realm/test/log.jsonl', error),
      ),
    ) as RenderError;
    assert.true(
      extractError.error.sessionExpired,
      "a file extract's error is marked too",
    );
  });
});
