import type { TemplateOnlyComponent } from '@ember/component/template-only';

import { BoxelIcon } from '@cardstack/boxel-ui/icons';

// Step 1 of the Host URLs wizard: a drawing of a workspace that Boxel serves
// to visitors across the internet, and what that means for the owner. The three
// columns of text stand under the three parts of the drawing.

interface Signature {
  Args: {
    realmName: string;
    // The workspace's address, or one it can have, shown in the drawing.
    address: string | undefined;
  };
}

const HowItWorks: TemplateOnlyComponent<Signature> = <template>
  <div class='how-it-works' data-test-host-url-how-it-works>
    <div class='graphic' aria-hidden='true'>
      <svg viewBox='0 0 600 200'>
        <defs>
          <linearGradient
            id='host-url-graphic-edge'
            x1='0'
            y1='0'
            x2='1'
            y2='1'
          >
            <stop class='highlight-stop' offset='0' />
            <stop class='highlight-stop' offset='1' stop-opacity='0.25' />
          </linearGradient>
          <linearGradient
            id='host-url-graphic-line'
            x1='0'
            y1='0'
            x2='1'
            y2='1'
          >
            <stop class='ink-stop' offset='0' stop-opacity='0.7' />
            <stop class='far-stop' offset='1' stop-opacity='0.55' />
          </linearGradient>
          <radialGradient
            id='host-url-graphic-ball'
            cx='0.32'
            cy='0.28'
            r='0.85'
          >
            <stop class='far-stop' offset='0' stop-opacity='0.5' />
            <stop class='far-stop' offset='1' stop-opacity='0.06' />
          </radialGradient>
        </defs>

        {{! The workspace: a window of cards, with the home page lit. }}
        <g transform='translate(34 45)'>
          <rect class='window' width='132' height='110' rx='12' />
          <g class='dim'>
            <circle cx='14' cy='13' r='2.5' />
            <circle cx='23' cy='13' r='2.5' />
            <circle cx='32' cy='13' r='2.5' />
          </g>
          <rect class='home' x='11' y='26' width='110' height='34' rx='6' />
          <rect
            class='highlight'
            x='20'
            y='35'
            width='42'
            height='5'
            rx='2.5'
          />
          <rect class='dim' x='20' y='46' width='70' height='4' rx='2' />
          <rect class='card' x='11' y='67' width='51' height='32' rx='6' />
          <rect class='card' x='70' y='67' width='51' height='32' rx='6' />
        </g>

        {{! The internet: a globe. }}
        <g stroke='url(#host-url-graphic-line)'>
          <circle cx='488' cy='100' r='66' fill='url(#host-url-graphic-ball)' />
          <ellipse cx='488' cy='100' rx='24' ry='66' />
          <ellipse cx='488' cy='100' rx='50' ry='66' />
          <path d='M422 100H554M431 67H545M431 133H545' />
        </g>

        {{! The connections, and the light that travels along them: from the
            workspace to Boxel, then from Boxel to the visitors. }}
        <g class='rings'>
          <circle cx='300' cy='100' r='62' stroke-opacity='0.28' />
          <circle cx='300' cy='100' r='84' stroke-opacity='0.12' />
        </g>
        <g class='wires'>
          <path d='M166 100H262' />
          <path d='M338 100C392 100 402 58 452 56' />
          <path d='M338 100C400 100 450 96 532 88' />
          <path d='M338 100C392 100 410 146 470 150' />
        </g>
        <g class='signals'>
          <path class='arriving' pathLength='100' d='M166 100H262' />
          <path pathLength='100' d='M338 100C392 100 402 58 452 56' />
          <path pathLength='100' d='M338 100C400 100 450 96 532 88' />
          <path pathLength='100' d='M338 100C392 100 410 146 470 150' />
        </g>

        {{! Boxel. }}
        <rect
          class='boxel'
          x='262'
          y='62'
          width='76'
          height='76'
          rx='22'
          stroke='url(#host-url-graphic-edge)'
        />
        <BoxelIcon class='mark' x='280' y='80' width='40' height='40' />

        {{! The visitors. }}
        <g class='visitors'>
          <g transform='translate(452 56)'>
            <circle r='12' />
            <path
              d='M0-6a3 3 0 1 1 0 6a3 3 0 0 1 0-6M-5.5 6.5a5.5 4.6 0 0 1 11 0z'
            />
          </g>
          <g transform='translate(532 88)'>
            <circle r='12' />
            <path
              d='M0-6a3 3 0 1 1 0 6a3 3 0 0 1 0-6M-5.5 6.5a5.5 4.6 0 0 1 11 0z'
            />
          </g>
          <g transform='translate(470 150)'>
            <circle r='12' />
            <path
              d='M0-6a3 3 0 1 1 0 6a3 3 0 0 1 0-6M-5.5 6.5a5.5 4.6 0 0 1 11 0z'
            />
          </g>
        </g>
      </svg>
      {{#if @address}}
        <p class='address'>{{@address}}</p>
      {{/if}}
    </div>
    <ol class='parts'>
      <li>
        <strong>You edit</strong>
        Work in
        {{@realmName}}
        as usual.
      </li>
      <li>
        <strong>Boxel serves it</strong>
        Edits to public cards show on your site at once, unfinished ones too.
      </li>
      <li>
        <strong>Visitors see what you allow</strong>
        Your home page, and the cards your policy lets them read.
      </li>
    </ol>
  </div>

  <style scoped>
    .how-it-works {
      display: flex;
      flex-direction: column;
      gap: var(--boxel-sp);
      min-width: 0;
    }
    /* A picture on a fixed dark ground, so its colors don't follow a theme. */
    .graphic {
      --graphic-ground: color-mix(
        in oklab,
        var(--boxel-700) 70%,
        var(--boxel-dark)
      );
      --graphic-ink: var(--boxel-light);
      --graphic-highlight: var(--boxel-highlight);
      --graphic-near: var(--boxel-blue);
      --graphic-far: var(--boxel-lilac);
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: var(--boxel-sp-xs);
      padding: var(--boxel-sp-sm);
      border-radius: var(--boxel-border-radius);
      background:
        radial-gradient(
          circle at 50% 42%,
          color-mix(in oklab, var(--graphic-highlight) 20%, transparent),
          transparent 38%
        ),
        radial-gradient(
          circle at 92% 10%,
          color-mix(in oklab, var(--graphic-far) 45%, transparent),
          transparent 48%
        ),
        radial-gradient(
          circle at 4% 100%,
          color-mix(in oklab, var(--graphic-near) 32%, transparent),
          transparent 46%
        ),
        var(--graphic-ground);
      color: var(--graphic-ink);
    }
    svg {
      display: block;
      fill: none;
    }
    .graphic > svg {
      width: 100%;
      height: auto;
    }
    .highlight-stop {
      stop-color: var(--graphic-highlight);
    }
    .far-stop {
      stop-color: var(--graphic-far);
    }
    .ink-stop {
      stop-color: var(--graphic-ink);
    }
    .window {
      fill: var(--graphic-ink);
      fill-opacity: 0.08;
      stroke: var(--graphic-ink);
      stroke-opacity: 0.25;
    }
    .card,
    .dim {
      fill: var(--graphic-ink);
      fill-opacity: 0.16;
    }
    .dim {
      fill-opacity: 0.35;
    }
    .home {
      fill: var(--graphic-highlight);
      fill-opacity: 0.16;
      stroke: var(--graphic-highlight);
    }
    .highlight {
      fill: var(--graphic-highlight);
    }
    .rings,
    .wires,
    .signals {
      stroke: var(--graphic-highlight);
    }
    .wires {
      stroke-width: 1.5;
      stroke-opacity: 0.55;
    }
    .boxel,
    .visitors circle {
      fill: var(--graphic-ground);
      stroke-width: 1.5;
    }
    .mark {
      --icon-color: var(--graphic-highlight);
    }
    .visitors circle {
      stroke: var(--graphic-highlight);
    }
    .visitors path {
      fill: var(--graphic-highlight);
    }
    /* Each path is 100 long, whatever its length in the drawing. At rest the
       dash is past the end of its path, out of sight. */
    .signals {
      stroke-width: 3;
      stroke-linecap: round;
      stroke-dasharray: 10 110;
      stroke-dashoffset: -104;
    }
    /* Three passes, under five seconds: motion that goes on for longer needs a
       control to pause it. */
    @media (prefers-reduced-motion: no-preference) {
      .signals path {
        animation: leave 1.6s linear 3;
      }
      .signals .arriving {
        animation-name: arrive;
      }
    }
    @keyframes arrive {
      from {
        stroke-dashoffset: 14;
      }
      45%,
      to {
        stroke-dashoffset: -104;
      }
    }
    @keyframes leave {
      from,
      45% {
        stroke-dashoffset: 14;
      }
      to {
        stroke-dashoffset: -104;
      }
    }
    .address {
      max-width: 100%;
      margin: 0;
      padding: var(--boxel-sp-4xs) var(--boxel-sp-sm);
      border: 1px solid color-mix(in oklab, var(--graphic-ink) 25%, transparent);
      border-radius: var(--boxel-border-radius-xl);
      background: color-mix(in oklab, var(--graphic-ink) 8%, transparent);
      font-size: var(--boxel-font-size-xs);
      line-height: var(--boxel-line-height-xs);
      text-align: center;
      overflow-wrap: break-word;
    }
    .parts {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr));
      gap: var(--boxel-sp);
      margin: 0;
      padding: 0;
      list-style: none;
      color: var(--muted-foreground);
      font-size: var(--boxel-font-size-sm);
      line-height: var(--boxel-line-height-sm);
    }
    .parts strong {
      display: block;
      margin-bottom: var(--boxel-sp-4xs);
      color: var(--foreground);
      font-weight: 600;
    }
  </style>
</template>;

export default HowItWorks;
