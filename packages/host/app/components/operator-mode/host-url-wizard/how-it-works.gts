import type { TemplateOnlyComponent } from '@ember/component/template-only';

// Step 1 of the Host URLs wizard: a drawing of a workspace that Boxel serves
// to the internet, and what that means for the owner. The three columns of
// text stand under the three parts of the drawing.

interface Signature {
  Args: {
    realmName: string;
    // An address the workspace can have, shown in the drawing.
    address: string | undefined;
  };
}

const HowItWorks: TemplateOnlyComponent<Signature> = <template>
  <div class='how-it-works' data-test-host-url-how-it-works>
    <div class='graphic' aria-hidden='true'>
      <svg viewBox='0 0 600 170'>
        {{! The connections, with dots of light that travel along them. }}
        <path class='wire' d='M154 84 H236' />
        <path class='wire' d='M364 84 H446' />
        <path class='signal' d='M154 84 H236' />
        <path class='signal' d='M364 84 H446' />

        {{! The workspace: a window of cards. }}
        <g transform='translate(40 36)'>
          <rect class='window' width='114' height='96' rx='10' />
          <rect class='highlight' x='10' y='10' width='94' height='13' rx='3' />
          <rect class='tile' x='10' y='31' width='43' height='24' rx='4' />
          <rect class='tile' x='61' y='31' width='43' height='24' rx='4' />
          <rect class='tile' x='10' y='62' width='43' height='24' rx='4' />
          <rect class='tile' x='61' y='62' width='43' height='24' rx='4' />
        </g>

        {{! Boxel: a server. }}
        <g transform='translate(236 28)'>
          <circle class='glow' cx='64' cy='56' r='82' />
          <rect class='highlight' width='128' height='112' rx='16' />
          <g class='rack'>
            <rect x='16' y='18' width='96' height='20' rx='5' />
            <rect x='16' y='46' width='96' height='20' rx='5' />
            <rect x='16' y='74' width='96' height='20' rx='5' />
          </g>
          <g class='light'>
            <circle cx='28' cy='28' r='3.5' />
            <circle cx='28' cy='56' r='3.5' />
            <circle cx='28' cy='84' r='3.5' />
          </g>
        </g>

        {{! The internet: a globe, with visitors around it. }}
        <g class='globe' transform='translate(500 84)'>
          <circle r='46' />
          <ellipse rx='20' ry='46' />
          <path d='M-46 0 H46 M-40 -22 H40 M-40 22 H40' />
        </g>
        <g class='visitor'>
          <circle cx='452' cy='36' r='6' />
          <circle cx='552' cy='40' r='6' />
          <circle cx='566' cy='96' r='6' />
          <circle cx='534' cy='140' r='6' />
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
        Edits to public cards show on your site at once, unfinished ones too. A
        new card stays hidden until you make it public.
      </li>
      <li>
        <strong>Visitors see what you allow</strong>
        Only the cards you make public. Everything else stays hidden.
      </li>
    </ol>
  </div>

  <style scoped>
    .how-it-works {
      display: flex;
      flex-direction: column;
      gap: var(--boxel-sp);
    }
    /* A picture on a fixed dark ground, so its colors don't follow a theme. */
    .graphic {
      --graphic-ground: var(--boxel-700);
      --graphic-ink: var(--boxel-light);
      --graphic-line: var(--boxel-400);
      --graphic-highlight: var(--boxel-highlight);
      padding: var(--boxel-sp-sm);
      border-radius: var(--boxel-border-radius);
      background: var(--graphic-ground);
      color: var(--graphic-ink);
    }
    svg {
      display: block;
      width: 100%;
      height: auto;
    }
    .window {
      fill: var(--graphic-ink);
    }
    .tile {
      fill: var(--boxel-200);
    }
    .highlight {
      fill: var(--graphic-highlight);
    }
    .glow {
      fill: var(--graphic-highlight);
      opacity: 0.12;
    }
    .rack {
      fill: var(--graphic-ground);
      opacity: 0.85;
    }
    .light {
      fill: var(--graphic-highlight);
    }
    .wire,
    .signal,
    .globe {
      fill: none;
      stroke: var(--graphic-line);
      stroke-width: 2.5;
    }
    .signal {
      stroke: var(--graphic-highlight);
      stroke-width: 5;
      stroke-linecap: round;
      stroke-dasharray: 0.1 20.4;
      /* Three passes, under five seconds: motion that goes on for longer needs
         a control to pause it. */
      animation: travel 1.6s linear 3;
    }
    .visitor {
      fill: var(--graphic-highlight);
    }
    @keyframes travel {
      from {
        stroke-dashoffset: 20.5;
      }
      to {
        stroke-dashoffset: 0;
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .signal {
        animation: none;
      }
    }
    .address {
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
