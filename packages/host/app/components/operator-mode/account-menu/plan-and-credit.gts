import type { TemplateOnlyComponent } from '@ember/component/template-only';
import { on } from '@ember/modifier';

import Info from '@cardstack/boxel-icons/info';
import { Button } from '@cardstack/pretui/components/button';
import { IconButton } from '@cardstack/pretui/components/icon-button';
import { Popover } from '@cardstack/pretui/components/popover';
import { ProgressBar } from '@cardstack/pretui/components/progress-bar';

import { cn } from '@cardstack/boxel-ui/helpers';

import WithSubscriptionData from '@cardstack/host/components/with-subscription-data';

// The signed-in account's plan and credit, in the account menu: the plan with
// a quiet "Upgrade plan", the monthly credit left with a meter of it, and the
// extra credit with "Buy more credits". Out of credit, the meter and the
// values turn the destructive color and "Buy more credits" becomes the
// menu's main action. An "i" beside the monthly credit says when the next
// daily free credit tops up a low balance, or, on the day one did, that it
// did.

interface Signature {
  Args: {
    onUpgradePlan: () => void;
    onBuyCredits: () => void;
  };
}

const PlanAndCredit: TemplateOnlyComponent<Signature> = <template>
  <WithSubscriptionData as |data|>
    <div
      class={{cn 'plan-and-credit' out-of-credit=data.isOutOfCredit}}
      data-test-credit-info
    >
      <div class='line'>
        <span class='plan'><data.plan @displayCreditIcon={{false}} />
          plan</span>
        <Button
          class='upgrade'
          @tone='neutral'
          @appearance='link'
          @size='s'
          {{on 'click' @onUpgradePlan}}
          data-test-upgrade-plan-button
        >Upgrade plan</Button>
      </div>
      <div class='monthly'>
        <div class='line'>
          <span class='label'>Monthly credit</span>
          <span class='amount'>
            <data.monthlyCredit @displayCreditIcon={{false}} />
            {{#if data.dailyGrantMenuNote}}
              <Popover
                class='grant'
                @placement='bottom-end'
                @label='Daily free credit'
              >
                <:trigger as |open toggle|>
                  <IconButton
                    class='grant-button'
                    @icon={{Info}}
                    @label='About the daily free credit'
                    @tone='neutral'
                    @appearance='plain'
                    @size='xs'
                    @shape='pill'
                    aria-expanded={{if open 'true' 'false'}}
                    {{on 'click' toggle}}
                    data-test-daily-grant-button
                  />
                </:trigger>
                <:default>
                  <div class='grant-note' data-test-daily-grant-note>
                    {{#each data.dailyGrantMenuNote as |line|}}
                      <p>{{line}}</p>
                    {{/each}}
                  </div>
                </:default>
              </Popover>
            {{/if}}
          </span>
        </div>
        {{#if data.monthlyCreditIncluded}}
          <ProgressBar
            class='meter'
            @value={{if data.monthlyCreditLeft data.monthlyCreditLeft 0}}
            @max={{data.monthlyCreditIncluded}}
            @hue={{if
              data.isOutOfPlanCreditAllowance
              'var(--destructive-ink)'
              'var(--foreground)'
            }}
            aria-label='Monthly credit left'
            data-test-monthly-credit-meter
          />
        {{/if}}
      </div>
      <div class='line'>
        <span class='label'>Extra credit
          <data.additionalCredit @displayCreditIcon={{false}} /></span>
        {{#unless data.isOutOfCredit}}
          <div class='buy-more' data-test-buy-more-credits>
            <Button
              @tone='neutral'
              @appearance='outlined'
              @shape='pill'
              @size='s'
              {{on 'click' @onBuyCredits}}
            >Buy more credits</Button>
          </div>
        {{/unless}}
      </div>
      {{#if data.isOutOfCredit}}
        <div class='buy-more out-of-credit' data-test-buy-more-credits>
          <Button
            class='buy-more-main'
            @tone='primary'
            @appearance='accent'
            @shape='pill'
            {{on 'click' @onBuyCredits}}
          >Buy more credits</Button>
        </div>
      {{/if}}
    </div>
  </WithSubscriptionData>

  <style scoped>
    .plan-and-credit {
      display: flex;
      flex-direction: column;
      gap: var(--boxel-sp-xs);
      padding-top: var(--boxel-sp-xs);
      border-top: 1px solid var(--boxel-light-10);
      font-size: var(--boxel-font-size-xs);
    }
    .line {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--boxel-sp-xs);
      min-height: 1.5rem;
    }
    .plan {
      display: flex;
      align-items: center;
      gap: var(--boxel-sp-5xs);
      font-size: var(--boxel-font-size-sm);
      font-weight: 600;
    }
    .upgrade {
      flex: none;
    }
    .label {
      display: flex;
      align-items: center;
      gap: var(--boxel-sp-2xs);
      color: var(--muted-foreground);
    }
    .amount {
      display: flex;
      align-items: center;
      gap: var(--boxel-sp-5xs);
    }
    .monthly {
      /* The track has to show against the account box, which --inset, the
         bar's default track, matches: at 40% the foreground reaches 3:1
         against the box, and the full-foreground fill 3:1 against it. */
      --pretui-progress-track: color-mix(
        in oklch,
        var(--foreground) 40%,
        transparent
      );
      display: flex;
      flex-direction: column;
      gap: var(--boxel-sp-5xs);
    }
    .grant {
      --pretui-popover-width: 15rem;
      --pretui-popover-min-width: 0;
    }
    .grant-note {
      display: flex;
      flex-direction: column;
      gap: var(--boxel-sp-4xs);
      font-size: var(--boxel-font-size-xs);
      line-height: 1.4;
    }
    .grant-note p {
      margin: 0;
    }
    .buy-more {
      flex: none;
    }
    .buy-more.out-of-credit {
      display: flex;
    }
    .buy-more-main {
      flex: 1;
    }
  </style>
</template>;

export default PlanAndCredit;
