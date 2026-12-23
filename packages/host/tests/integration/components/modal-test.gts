import { render, settled } from '@ember/test-helpers';
import { tracked } from '@glimmer/tracking';

import { module, test } from 'qunit';

import { Modal as BoxelUIModal } from '@cardstack/boxel-ui/components';

import Modal from '@cardstack/host/components/modal';

import { setupRenderingTest } from '../../helpers/setup';

class OpenModals {
  @tracked hostOpen = true;
  @tracked boxelUIOpen = true;
}

module('Integration | Component | Modal', function (hooks) {
  setupRenderingTest(hooks);

  test("closing host's modal over a card's boxel-ui modal keeps the page locked", async function (assert) {
    let open = new OpenModals();
    let noop = () => undefined;
    assert
      .dom(document.body)
      .doesNotHaveClass('has-modal', 'no modal is open before the test');

    await render(
      <template>
        <BoxelUIModal @isOpen={{open.boxelUIOpen}} @onClose={{noop}}>
          card modal
        </BoxelUIModal>
        <Modal @isOpen={{open.hostOpen}} @onClose={{noop}}>
          host modal
        </Modal>
      </template>,
    );
    assert
      .dom(document.body)
      .hasClass('has-modal', 'both open modals set the class');

    open.hostOpen = false;
    await settled();
    assert
      .dom(document.body)
      .hasClass('has-modal', 'the card modal still holds the class');

    open.boxelUIOpen = false;
    await settled();
    assert
      .dom(document.body)
      .doesNotHaveClass('has-modal', 'the last modal to close removes it');
  });
});
