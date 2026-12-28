// Pretui — Switch example gallery.
import type { TemplateOnlyComponent } from '@ember/component/template-only';
import { uniqueId } from '@ember/helper';
import {
  Lab,
  Row,
  Stack,
  SUPPLIERS,
  pick,
  seedFrom,
} from '../examples-kit';
import type { ExampleSpec } from '../examples-kit';
import { Switch } from './switch';

// ── Switch ───────────────────────────────────────────────────────────────
const SWI = seedFrom('Switch');
const swiSupplier = pick(SWI, 0, SUPPLIERS);
const swiPortalLabel = 'Sync with the ' + swiSupplier + ' portal';

const SwitchPrefs: TemplateOnlyComponent = <template>
  <Stack>
    <Row>
      {{#let (uniqueId) as |id|}}
        <Switch @controlId={{id}} @defaultChecked={{true}} />
        <Lab><label for={{id}}>Alert on price changes</label></Lab>
      {{/let}}
    </Row>
    <Row>
      {{#let (uniqueId) as |id|}}
        <Switch @controlId={{id}} />
        <Lab><label for={{id}}>Auto-publish the seasonal menu</label></Lab>
      {{/let}}
    </Row>
  </Stack>
</template>;

const SwitchGuarded: TemplateOnlyComponent = <template>
  <Row>
    {{#let (uniqueId) as |id|}}
      <Switch @controlId={{id}} @disabled={{true}} />
      <Lab><label for={{id}}>{{swiPortalLabel}}</label></Lab>
    {{/let}}
  </Row>
</template>;

export const EXAMPLES_SWITCH: Record<string, ExampleSpec[]> = {
  Switch: [
    {
      title: 'Notification preferences',
      note: 'Label text sits beside the control, sentence case.',
      component: SwitchPrefs,
    },
    {
      title: 'Guarded until ready',
      note: 'Disabled until portal credentials land.',
      component: SwitchGuarded,
    },
  ],
};

