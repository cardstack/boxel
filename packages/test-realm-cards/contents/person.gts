import { on } from '@ember/modifier';

import CreateAiAssistantRoomTool from '@cardstack/boxel-host/commands/create-ai-assistant-room';
import SendAiAssistantMessageTool from '@cardstack/boxel-host/commands/send-ai-assistant-message';
// import SwitchSubmodeTool from '@cardstack/boxel-host/commands/switch-submode';

import {
  contains,
  field,
  Component,
  CardDef,
  FieldDef,
} from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';
import { bxl, jq } from '@cardstack/bxl';

export class Person extends CardDef {
  @field firstName = contains(StringField);
  @field lastName = contains(StringField);
  @field email = contains(StringField);
  @field posts = contains(NumberField);
  @field fullName = contains(StringField, {
    computeVia: bxl(
      jq`"\(js_string(if .firstName == null then "" else .firstName end)) \(js_string(if .lastName == null then "" else .lastName end))"`,
    ),
  });
  @field cardTitle = contains(StringField, {
    computeVia: bxl(
      jq`"\(js_string(if .firstName == null then "" else .firstName end)) \(js_string(if .lastName == null then "" else .lastName end))"`,
    ),
  });
  @field cardDescription = contains(StringField, {
    computeVia: bxl(jq`"Person"`),
  });

  static isolated = class Isolated extends Component<typeof this> {
    runSwitchToCodeModeCommandViaAiAssistant = async () => {
      let commandContext = this.args.context?.commandContext;
      if (!commandContext) {
        console.error('No command context found');
        return;
      }
      let createAIAssistantRoomCommand = new CreateAiAssistantRoomTool(
        commandContext,
      );
      let { roomId } = await createAIAssistantRoomCommand.execute({
        name: 'AI Assistant Room',
      });
      let sendAiAssistantMessageCommand = new SendAiAssistantMessageTool(
        commandContext,
      );
      await sendAiAssistantMessageCommand.execute({
        roomId,
        prompt: 'Switch to code mode',
      });
    };
    <template>
      <h1><@fields.firstName /></h1>
      <h1><@fields.cardTitle /></h1>
      <button
        {{on 'click' this.runSwitchToCodeModeCommandViaAiAssistant}}
        data-test-switch-to-code-mode-button
      >Switch to code-mode</button>
    </template>
  };
  static embedded = class Embedded extends Component<typeof this> {
    <template>
      <h3>Person: <@fields.firstName /></h3>
      <h1><@fields.cardTitle /></h1>
    </template>
  };
  static fitted = class Fitted extends Component<typeof this> {
    <template>
      <h3>Person: <@fields.firstName /></h3>
      <h1><@fields.cardTitle /></h1>
    </template>
  };
}

export class PersonField extends FieldDef {
  @field firstName = contains(StringField);
  @field lastName = contains(StringField);
  @field email = contains(StringField);
  @field posts = contains(NumberField);
  @field fullName = contains(StringField, {
    computeVia: bxl(
      jq`"\(js_string(if .firstName == null then "" else .firstName end)) \(js_string(if .lastName == null then "" else .lastName end))"`,
    ),
  });
  @field cardTitle = contains(StringField, {
    computeVia: bxl(
      jq`"\(js_string(if .firstName == null then "" else .firstName end)) \(js_string(if .lastName == null then "" else .lastName end))"`,
    ),
  });
  @field cardDescription = contains(StringField, {
    computeVia: bxl(jq`"Person"`),
  });

  static isolated = class Isolated extends Component<typeof this> {
    <template>
      <h1><@fields.firstName /></h1>
      <h1><@fields.cardTitle /></h1>
    </template>
  };
  static embedded = class Embedded extends Component<typeof this> {
    <template>
      <h3>Person: <@fields.firstName /></h3>
      <h1><@fields.cardTitle /></h1>
    </template>
  };
}
