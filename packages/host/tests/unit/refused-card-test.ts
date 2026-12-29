import { module, test } from 'qunit';

import { isRefusal } from '@cardstack/host/components/operator-mode/refused-card';

import { realmInfoFetchFailure } from '@cardstack/host/services/realm';
import type { CardErrorJSONAPI } from '@cardstack/host/services/store';

// A card shows that the signed-in account can't open it only when the realm
// refused the account: a 401 or 403 on the card or on its realm's info.
module('Unit | refused-card', function () {
  function error(fields: Partial<CardErrorJSONAPI>): CardErrorJSONAPI {
    return {
      id: 'https://realm.example.test/card',
      status: 500,
      title: 'Card Error',
      message: '',
      ...fields,
    } as CardErrorJSONAPI;
  }

  test('a refusal of the card or of its realm info', function (assert) {
    assert.true(isRefusal(error({ status: 403 }), true));
    assert.true(isRefusal(error({ status: 401 }), true));
    assert.true(
      isRefusal(
        error({
          message: realmInfoFetchFailure(
            'https://realm.example.test/example-user/example-realm/',
            403,
          ),
        }),
        false,
      ),
    );
  });

  test('a card hidden by the policy of a realm that judges the account by it', function (assert) {
    assert.true(
      isRefusal(error({ status: 404, message: 'Could not find it' }), true),
      'its realm answers 404 to an account its policy refuses',
    );
    assert.false(
      isRefusal(error({ status: 404, message: 'Could not find it' }), false),
      'any other account is told the card is missing',
    );
  });

  test('any other error keeps its own message', function (assert) {
    assert.false(isRefusal(error({ status: 404, message: 'missing' }), false));
    assert.false(
      isRefusal(
        error({
          message: realmInfoFetchFailure(
            'https://realm.example.test/example-user/example-realm/',
            500,
          ),
        }),
        true,
      ),
    );
    assert.false(isRefusal(error({ message: 'Cannot read properties' }), true));
  });
});
