import {
  FieldDef,
  field,
  contains,
  primitive,
} from '@cardstack/base/card-api';
import { concat } from '@ember/helper';
import { htmlSafe } from '@ember/template';
import { Component } from '@cardstack/base/card-api';
import { RadioGroup } from '@cardstack/pretui/components/radio-group';
import { not } from '@cardstack/boxel-ui/helpers';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';

class BodyBalance extends FieldDef {
  static displayName = 'Body Balance';
  static [primitive]:
    | '0/10'
    | '1/9'
    | '2/8'
    | '3/7'
    | '4/6'
    | '5/5'
    | '6/4'
    | '7/3'
    | '8/2'
    | '9/1'
    | '10/0';

  static embedded = class Embedded extends Component<typeof this> {
    <template>
      {{@model}}
    </template>
  };
  static edit = class Edit extends Component<typeof this> {
    <template>
      <div class='radio-group' data-test-radio-group={{@fieldName}}>
        <RadioGroup
          @label='Body Balance'
          @orientation='horizontal'
          @variant='outlined'
          @options={{this.items}}
          @value={{this.value}}
          @disabled={{not @canEdit}}
          @onValueChange={{@set}}
        />
      </div>
      <style scoped></style>
    </template>

    private items = [
      { value: '0/10', label: '0/10' },
      { value: '1/9', label: '1/9' },
      { value: '2/8', label: '2/8' },
      { value: '3/7', label: '3/7' },
      { value: '4/6', label: '4/6' },
      { value: '5/5', label: '5/5' },
      { value: '6/4', label: '6/4' },
      { value: '7/3', label: '7/3' },
      { value: '8/2', label: '8/2' },
      { value: '9/1', label: '9/1' },
      { value: '10/0', label: '10/0' },
    ];

    get value() {
      // '' keeps the group controlled when the field is cleared
      return this.args.model ?? '';
    }
  };
  static atom = class Atom extends Component<typeof this> {
    <template>
      {{@model}}
    </template>
  };
}

export class BoardAnnotation extends FieldDef {
  static displayName = 'Board Annotation';
  @field position = contains(NumberField, {
    description:
      'The position on the turn that the annotation describes. Each turn is divided into 10 equal sections, where position 0 is the beginning of the turn, position 5 is the fall line, and position 10 is the end of the turn.',
  });
  @field comment = contains(StringField, {
    description: 'A comment to include in the annotation.',
  });
  @field bodyPositionDegrees = contains(NumberField, {
    description:
      'The angle at which the body is facing where 0 degrees is in the direction the board is travelling, and a positive angle the side of the board opposite to where your feet are pointing.',
  });
  @field bodyBalance = contains(BodyBalance, {
    description: `The amount of weight to distribute between the front of the board and the back of the board. The first number is the proportion of the weight for the front of the board, the second number is the proportion of the weight for the back of the board. This is expressed as a proportion of 10. So "5/5" represents an even rider weight distribution between the front of the board and the back of the board. "6/4" represents that 60% of the rider's weight is over the front of the board and 40% of the rider's weight is over the back of the board. "4/6" represents that 40% of the riders weight is over the front of the board and 60% of the rider's weight is over the back of the board.`,
  });
  @field edgeAngleDegrees = contains(NumberField, {
    description:
      'The edge angle is the angle the edge of the board makes with the ground. When the board is lying flat on the snow the edge angle is 0 degrees. At the most extreme part of the turn the edge angle is at or above 90 degrees with the ground.',
  });

  static embedded = class Embedded extends Component<typeof this> {
    // It would be great is this could be unpersisted application
    // state that could be shared with this field--similar to component arguments
    get stance() {
      return (globalThis as any).__carvingDiagram?.stance ?? 'regular';
    }
    get hasBodyBalance() {
      return this.args.model.bodyBalance != null;
    }
    get hasBodyPosition() {
      return this.args.model.bodyPositionDegrees != null;
    }
    get hasEdgeAngle() {
      return this.args.model.edgeAngleDegrees != null;
    }
    get hasBoard() {
      return this.hasBodyPosition || this.hasBodyBalance || this.hasEdgeAngle;
    }
    get balanceToe() {
      return this.args.model.bodyBalance
        ? this.args.model.bodyBalance.split('/').shift()!
        : 5;
    }
    get balanceHeel() {
      return this.args.model.bodyBalance
        ? this.args.model.bodyBalance.split('/').pop()!
        : 5;
    }
    get positionDegrees() {
      return this.args.model.bodyPositionDegrees ?? 0;
    }
    get edgeAngleDegrees() {
      return this.args.model.edgeAngleDegrees ?? 0;
    }
    get positionStyle() {
      let stanceFactor = this.stance === 'regular' ? -1 : 1;
      return htmlSafe(
        `transform: rotate(${stanceFactor * this.positionDegrees}deg)`,
      );
    }
    get edgeRayStyle() {
      return htmlSafe(`transform: rotate(${-1 * this.edgeAngleDegrees}deg)`);
    }
    <template>
      {{#if this.hasBoard}}
        <div class='board'>
          {{#if this.hasEdgeAngle}}
            <div class='edge-angle'>
              <div class='angle'>
                {{! template-lint-disable no-inline-styles }}
                <div class='ray' style={{this.edgeRayStyle}}></div>
              </div>
              <div class='degrees'>{{this.edgeAngleDegrees}}° Edge</div>
            </div>
          {{/if}}
          {{#if this.hasBodyBalance}}
            <div class='body-balance'>
              <div
                class='balance {{concat "balance-" this.balanceToe}}'
              >{{this.balanceToe}}</div>
              <div
                class='balance {{concat "balance-" this.balanceHeel}}'
              >{{this.balanceHeel}}</div>
            </div>
          {{/if}}
          {{#if this.hasBodyPosition}}
            {{! template-lint-disable no-inline-styles }}
            <div class='body-position' style={{this.positionStyle}}><div
                class='position-value'
              >{{this.positionDegrees}}°</div>
              <div class='arrow'></div>
            </div>
          {{/if}}
        </div>
      {{/if}}
      {{#if @model.comment}}
        <div class='comment'>{{@model.comment}}</div>
      {{/if}}
      <style scoped>
        .comment {
          font-size: 13px;
          max-width: 60px;
          font-weight: normal;
        }
        .board {
          position: absolute;
          width: 173px;
          height: 34px;
          top: calc(50% - 17px);
          border: 1px solid black;
          border-radius: 9px;
          background: rgba(0, 0, 0, 0.5);
          transform: rotate(90deg);
        }
        .board:before {
          position: absolute;
          content: '';
          top: 3px;
          left: 33px;
          width: 17px;
          height: 25px;
          border: 1px solid black;
          border-radius: 10px 10px 5px 5px;
          background: rgba(0, 0, 0, 0.5);
          transform: rotate(-27deg);
        }
        .board:after {
          position: absolute;
          content: '';
          top: 3px;
          right: 49px;
          width: 17px;
          height: 25px;
          border: 1px solid black;
          border-radius: 10px 10px 5px 5px;
          background: rgba(0, 0, 0, 0.5);
          transform: rotate(-39deg);
        }
        .edge-angle {
          position: absolute;
          top: -35px;
          left: -5px;
        }
        .angle {
          position: absolute;
          height: 22px;
          width: 20px;
          clip-path: inset(0px 0px 0px 0px);
        }
        .angle:before {
          content: '';
          position: absolute;
          width: 30px;
          height: 0px;
          top: 20px;
          border: 1px solid rgba(0, 0, 0, 0.5);
        }
        .ray {
          position: absolute;
          top: 20px;
          clip-path: inset(0px -22px -20px 0px);
        }
        .ray:before {
          content: '';
          position: absolute;
          top: 0;
          width: 30px;
          height: 0px;
          border: 1px solid rgba(0, 0, 0, 0.5);
        }
        .ray:after {
          content: '';
          position: absolute;
          bottom: -11px;
          left: -11px;
          width: 20px;
          height: 20px;
          border: 1px solid rgba(0, 0, 0, 0.5);
          border-radius: 50%;
        }
        .degrees {
          position: absolute;
          top: 4px;
          left: 22px;
          text-wrap: nowrap;
        }
        .body-position {
          /*
          set the style to transform: rotate(-Xdeg); based on the body position value
          */
          position: absolute;
          top: -40px;
          left: 50%;
          font-weight: 600;
          font-size: 23px;
        }
        .body-balance {
          display: flex;
          font-weight: 600;
          color: white;
          font-size: 23px;
          flex-direction: row-reverse;
          clip-path: inset(0 0 0 0 round 9px);
        }
        .balance {
          flex: 1;
          padding-left: 45px;
          text-align: center;
        }
        .balance-0 {
          background: rgba(0, 0, 0, 0);
        }
        .balance-1 {
          background: rgba(0, 0, 0, 0.1);
        }
        .balance-2 {
          background: rgba(0, 0, 0, 0.2);
        }
        .balance-3 {
          background: rgba(0, 0, 0, 0.3);
        }
        .balance-4 {
          background: rgba(0, 0, 0, 0.4);
        }
        .balance-5 {
          background: rgba(0, 0, 0, 0.5);
        }
        .balance-6 {
          background: rgba(0, 0, 0, 0.6);
        }
        .balance-7 {
          background: rgba(0, 0, 0, 0.7);
        }
        .balance-8 {
          background: rgba(0, 0, 0, 0.8);
        }
        .balance-9 {
          background: rgba(0, 0, 0, 0.9);
        }
        .balance-10 {
          background: rgba(0, 0, 0, 1);
        }
        .arrow {
          font-weight: inherit;
          font-size: inherit;
          position: absolute;
          top: 15px;
          right: -45px;
          width: 35px;
          height: 5px;
          background-color: rgba(0, 0, 0, 1);
        }
        .arrow::after,
        .arrow::before {
          content: '';
          position: absolute;
          width: 20px;
          height: 5px;
          right: -8px;
          background-color: rgba(0, 0, 0, 1);
        }
        .arrow::after {
          top: -6px;
          transform: rotate(45deg);
        }
        .arrow::before {
          top: 5px;
          transform: rotate(-45deg);
        }
      </style>
    </template>
  };
}
