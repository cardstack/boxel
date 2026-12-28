import { ResizablePanelGroup } from '@cardstack/boxel-ui/components';
import type { Orientation } from '@cardstack/boxel-ui/components/resizable-panel-group/utils/types';
import { not } from '@cardstack/boxel-ui/helpers';
import { htmlSafe } from '@ember/template';
import type { RenderingTestContext } from '@ember/test-helpers';
import { clearRender, doubleClick, find, render } from '@ember/test-helpers';
import { triggerEvent } from '@ember/test-helpers';
import { tracked } from '@glimmer/tracking';
import { setupRenderingTest } from 'ember-qunit';
import { module, test } from 'qunit';

const RESIZE_HANDLE_WIDTH = 8;
const PANEL_INDEX_1_MIN_SIZE = 15;

class PanelProperties {
  @tracked defaultSize?: number;
  @tracked minSize?: number;
  @tracked maxSize?: number;
  @tracked collapsible: boolean;
  @tracked isHidden?: boolean;

  outerContainerStyle?: string;
  showResizeHandle?: boolean;
  constructor(
    panelArgs: {
      collapsible?: boolean;
      defaultSize?: number;
      isHidden?: boolean;
      maxSize?: number;
      minSize?: number;
      outerContainerStyle?: string;
      showResizeHandle?: boolean;
    } = {},
    testArgs: {
      outerContainerStyle?: string;
      showResizeHandle?: boolean;
    } = {},
  ) {
    let { defaultSize, minSize, maxSize, collapsible, isHidden } = panelArgs;
    let { outerContainerStyle, showResizeHandle } = testArgs;
    this.defaultSize = defaultSize;
    this.minSize = minSize;
    this.maxSize = maxSize;
    this.collapsible = collapsible ?? true;
    this.isHidden = isHidden;

    this.showResizeHandle = showResizeHandle;

    this.outerContainerStyle = outerContainerStyle;
  }
}

class RenderController {
  @tracked containerStyle = '';
  @tracked panels: PanelProperties[] = [];
  @tracked reverseCollapse = true;
}

interface MyTestContext extends RenderingTestContext {
  renderController: RenderController;
}

let orientationPropertiesToTest = [
  {
    orientation: 'horizontal' as Orientation,
    axis: 'x',
    dimension: 'width',
  },
  {
    orientation: 'vertical' as Orientation,
    axis: 'y',
    dimension: 'height',
  },
];

let moveResizePanelHandle = async function ({
  panelIndex,
  orientation,
  moveDelta, // A negative indicates movement to the left in a horizontal orientation and upward in a vertical orientation. Several are moves in one drag, each from where it started.
  hitAreaMargin = 0,
  moveWithSeparator = false, // Use the separator parent element of the handle to move
  afterMove, // Called after each move, before the pointer is released
  pointerType = 'mouse',
}: {
  afterMove?: (moveIndex: number) => void;
  hitAreaMargin?: number;
  moveDelta: number | number[];
  moveWithSeparator?: boolean;
  orientation: string;
  panelIndex: number;
  pointerType?: 'mouse' | 'touch';
}) {
  let groupEl = document.querySelector('[data-boxel-panel-group]');
  if (!groupEl) {
    throw new Error(`panelGroup is not found`);
  }
  let resizePanelHandles = document.querySelectorAll(
    `[data-boxel-panel-resize-handle-id]`,
  );
  let resizeHandleId = resizePanelHandles[panelIndex]!.getAttribute(
    'data-boxel-panel-resize-handle-id',
  );
  if (!resizeHandleId) {
    throw new Error(`resizePanelHandle with index: ${panelIndex} is not found`);
  }

  let groupRect = groupEl.getBoundingClientRect();
  let groupSizeInPixels =
    orientation === 'horizontal' ? groupRect.width : groupRect.height;
  let resizeHandleRect =
    resizePanelHandles[panelIndex]!.children[0]!.getBoundingClientRect();

  let elementToMove = find(
    `[data-boxel-panel-resize-handle-id="${resizeHandleId}"]`,
  );

  if (moveWithSeparator) {
    elementToMove = elementToMove!.parentElement;
  }

  await triggerEvent(
    elementToMove!,
    'pointerdown',
    orientation === 'horizontal'
      ? {
          clientX: resizeHandleRect.x + hitAreaMargin,
          clientY: resizeHandleRect.y,
          pointerType,
        }
      : {
          clientX: resizeHandleRect.x,
          clientY: resizeHandleRect.y + hitAreaMargin,
          pointerType,
        },
  );
  let moveDeltas = Array.isArray(moveDelta) ? moveDelta : [moveDelta];
  for (let [moveIndex, delta] of moveDeltas.entries()) {
    let moveDeltaInPixels = (groupSizeInPixels * delta) / 100;
    await triggerEvent(
      elementToMove!,
      'pointermove',
      orientation === 'horizontal'
        ? {
            clientX: resizeHandleRect.x + moveDeltaInPixels + hitAreaMargin,
            clientY: resizeHandleRect.y,
            pointerType,
          }
        : {
            clientX: resizeHandleRect.x,
            clientY: resizeHandleRect.y + moveDeltaInPixels + hitAreaMargin,
            pointerType,
          },
    );
    if (afterMove) {
      await waitForRerender();
      afterMove(moveIndex);
    }
  }
  await triggerEvent(elementToMove!, 'pointerup', { pointerType });
  await waitForRerender();
};

let assertPanels = function ({
  assert,
  orientation,
  panelSizesInPixels,
}: {
  assert: Assert;
  orientation: string;
  panelSizesInPixels: string[];
}) {
  let elements = document.querySelectorAll('[data-test-panel-index]');
  let computedStyles = Array.from(elements).map((element) =>
    window.getComputedStyle(element),
  );
  assert.deepEqual(computedStyles.length, panelSizesInPixels.length);
  for (let index = 0; index < panelSizesInPixels.length; index++) {
    assert.deepEqual(
      orientation === 'horizontal'
        ? computedStyles[index]!.width
        : computedStyles[index]!.height,
      panelSizesInPixels[index],
    );
  }
};

orientationPropertiesToTest.forEach((orientationProperties) => {
  module(
    `Integration | ResizablePanelGroup | ${orientationProperties.orientation}`,
    function (hooks) {
      setupRenderingTest(hooks);
      hooks.beforeEach(function (this: MyTestContext) {
        this.renderController = new RenderController();
        this.renderController.panels = [
          new PanelProperties(
            { defaultSize: 60 },
            {
              showResizeHandle: true,
              outerContainerStyle: `
                ${orientationProperties.dimension}: 100%;
                overflow-${orientationProperties.axis}: auto
              `,
            },
          ),
          new PanelProperties(
            {
              defaultSize: 40,
              minSize: PANEL_INDEX_1_MIN_SIZE,
            },
            {
              outerContainerStyle: `
                ${orientationProperties.dimension}: 100%
              `,
            },
          ),
        ];
      });

      async function renderResizablePanelGroup(
        renderController: RenderController,
      ) {
        await render(
          <template>
            {{! template-lint-disable no-inline-styles }}
            <div style={{htmlSafe renderController.containerStyle}}>
              <ResizablePanelGroup
                @orientation={{orientationProperties.orientation}}
                @reverseCollapse={{renderController.reverseCollapse}}
                as |ResizablePanel ResizeHandle|
              >
                {{#each renderController.panels as |panel index|}}
                  {{#if (not panel.isHidden)}}
                    <ResizablePanel
                      @defaultSize={{panel.defaultSize}}
                      @minSize={{panel.minSize}}
                      @maxSize={{panel.maxSize}}
                      @collapsible={{panel.collapsible}}
                    >
                      <div
                        class='panel'
                        style={{htmlSafe
                          (if
                            panel.outerContainerStyle
                            panel.outerContainerStyle
                            ''
                          )
                        }}
                        data-test-panel-index={{index}}
                      >
                        <div>
                          Panel
                          {{index}}
                        </div>
                      </div>
                    </ResizablePanel>
                    {{#if panel.showResizeHandle}}
                      <ResizeHandle />
                    {{/if}}
                  {{/if}}
                {{/each}}
              </ResizablePanelGroup>
            </div>
          </template>,
        );
        await waitForRerender();
      }

      async function renderCoverScene({
        overflow = 'auto',
        hasModalIcon = false,
        hasPopup = false,
        modalInset,
      }: {
        hasModalIcon?: boolean;
        hasPopup?: boolean;
        modalInset?: string;
        overflow?: string;
      }) {
        // Hiding the scrollbar leaves the row, not the scroller, beside the handle
        let scrollerStyle = htmlSafe(
          `display: flow-root; height: 100%; overflow: ${overflow}; scrollbar-width: none`,
        );
        // Reaches past its panel on every side, as a half-scrolled row does
        let rowStyle = htmlSafe('width: 600px; height: 600px; margin: -100px');
        let popupStyle = htmlSafe(
          'position: absolute; inset: 50px; z-index: 1',
        );
        let modalStyle = htmlSafe(
          `position: absolute; inset: ${modalInset}; z-index: 1`,
        );
        await render(
          <template>
            {{! template-lint-disable no-inline-styles }}
            <div style='position: relative; width: 300px; height: 300px'>
              <ResizablePanelGroup
                @orientation={{orientationProperties.orientation}}
                as |ResizablePanel ResizeHandle|
              >
                <ResizablePanel @defaultSize={{50}}>
                  <div style={{scrollerStyle}}>
                    <div style={{rowStyle}} data-test-row='0'>
                      {{#if hasPopup}}
                        <div style={{popupStyle}} data-test-popup></div>
                      {{/if}}
                    </div>
                  </div>
                </ResizablePanel>
                <ResizeHandle />
                <ResizablePanel @defaultSize={{50}}>
                  <div style={{scrollerStyle}}>
                    <div style={{rowStyle}} data-test-row='1'></div>
                  </div>
                </ResizablePanel>
              </ResizablePanelGroup>
              {{#if modalInset}}
                <div style={{modalStyle}} data-test-modal>
                  {{#if hasModalIcon}}
                    <svg width='100%' height='100%'>
                      <path d='M0 0H300V300H0z' data-test-modal-icon />
                    </svg>
                  {{/if}}
                </div>
              {{/if}}
            </div>
          </template>,
        );
        await waitForRerender();
      }

      // Presses 3px beside the handle, on whatever is there, and drags it 50px
      // back. Returns about how far the handle went, in the scene's own pixels.
      async function dragBesideHandle({
        side,
        pressOn,
      }: {
        pressOn: string;
        side: number;
      }) {
        let isHorizontal = orientationProperties.orientation === 'horizontal';
        let handle = find('[data-boxel-panel-resize-handle-id]') as HTMLElement;
        handle.scrollIntoView({ block: 'center', inline: 'center' });
        let handleRect = handle.getBoundingClientRect();
        // The test container is scaled down
        let scale = handleRect.width / handle.offsetWidth;
        let start = isHorizontal ? handleRect.left : handleRect.top;
        let end = isHorizontal ? handleRect.right : handleRect.bottom;
        let press = side === 0 ? start - 3 : end + 3;
        let point = (along: number) =>
          isHorizontal
            ? {
                clientX: along,
                clientY: handleRect.top + handleRect.height / 2,
              }
            : {
                clientX: handleRect.left + handleRect.width / 2,
                clientY: along,
              };
        let { clientX, clientY } = point(press);
        let target = document.elementFromPoint(clientX, clientY)!;
        if (!target.matches(pressOn)) {
          throw new Error(`the press isn't on ${pressOn}`);
        }

        await triggerEvent(target, 'pointerdown', point(press));
        await triggerEvent(target, 'pointermove', point(press - 50 * scale));
        await triggerEvent(target, 'pointerup', point(press - 50 * scale));
        await waitForRerender();

        let after = handle.getBoundingClientRect();
        return Math.round(
          ((isHorizontal ? after.left : after.top) - start) / scale,
        );
      }

      test<MyTestContext>(`it can lay out panels with a defined defaultSize and ${orientationProperties.orientation} orientation`, async function (assert) {
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);

        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['180px', '120px'],
        });

        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: -10,
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['150px', '150px'],
        });

        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: 20,
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['210px', '90px'],
        });

        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['300px', '0px'],
        });

        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['210px', '90px'],
        });

        // Update container size to simulate resizing window case
        let newContainerSize = 600 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${newContainerSize}px;
        `;
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['420px', '180px'],
        });
      });

      test<MyTestContext>(`it can handle dragging via the separator in ${orientationProperties.orientation} orientation`, async function (assert) {
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);

        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: -10,
          moveWithSeparator: true,
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['150px', '150px'],
        });
      });

      test<MyTestContext>(`it can lay out panels with a defined minSize and ${orientationProperties.orientation} orientation`, async function (assert) {
        this.renderController.panels[0]!.minSize = 40;
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);

        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['180px', '120px'],
        });

        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: -10,
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['150px', '150px'],
        });

        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: -20,
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['0px', '300px'],
        });

        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: 10,
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['120px', '180px'],
        });

        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: 10,
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['150px', '150px'],
        });

        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['300px', '0px'],
        });

        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['150px', '150px'],
        });
      });

      test<MyTestContext>(`it can lay out panels with a defined minSize, not collapsible, and ${orientationProperties.orientation} orientation`, async function (assert) {
        this.renderController.panels[0]!.minSize = 40;
        this.renderController.panels[0]!.collapsible = false;
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);

        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['180px', '120px'],
        });

        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: -10,
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['150px', '150px'],
        });

        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: -20,
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['120px', '180px'],
        });

        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['300px', '0px'],
        });

        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['120px', '180px'],
        });
      });

      test<MyTestContext>(`a double-click opens a panel a drag collapsed to the size it had before the drag, in ${orientationProperties.orientation} orientation`, async function (assert) {
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['180px', '120px'],
        });

        // From a size other than the panel's default, which a double-click
        // with nothing remembered would fall back to.
        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: -10,
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['150px', '150px'],
        });

        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: 45,
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['300px', '0px'],
        });

        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['150px', '150px'],
        });
      });

      test<MyTestContext>(`a double-click opens a first panel that started collapsed, with no default or minimum size, at half the group, in ${orientationProperties.orientation} orientation`, async function (assert) {
        this.renderController.reverseCollapse = false;
        this.renderController.panels[0]!.defaultSize = 0;
        this.renderController.panels[1]!.defaultSize = 100;
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['0px', '300px'],
        });

        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['150px', '150px'],
        });
      });

      test<MyTestContext>(`a double-click opens a panel that started collapsed no wider than the panel across the handle allows, in ${orientationProperties.orientation} orientation`, async function (assert) {
        this.renderController.reverseCollapse = false;
        this.renderController.panels[0]!.defaultSize = 0;
        this.renderController.panels[1]!.defaultSize = 100;
        this.renderController.panels[1]!.minSize = 60;
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);
        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['120px', '180px'],
        });
      });

      test<MyTestContext>(`a double-click leaves a panel that started collapsed closed when the panel across the handle can't give up its minimum, in ${orientationProperties.orientation} orientation`, async function (assert) {
        this.renderController.reverseCollapse = false;
        this.renderController.panels[0]!.defaultSize = 0;
        this.renderController.panels[0]!.minSize = 30;
        this.renderController.panels[1]!.defaultSize = 100;
        this.renderController.panels[1]!.minSize = 80;
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);
        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['0px', '300px'],
        });
      });

      test<MyTestContext>(`a double-click opens a panel that started collapsed at its minimum, in ${orientationProperties.orientation} orientation`, async function (assert) {
        this.renderController.panels[0]!.defaultSize = 100;
        this.renderController.panels[1]!.defaultSize = 0;
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['300px', '0px'],
        });

        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['255px', '45px'],
        });
      });

      test<MyTestContext>(`a double-click opens a first panel a drag collapsed to the size it had before the drag, in ${orientationProperties.orientation} orientation`, async function (assert) {
        this.renderController.reverseCollapse = false;
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);
        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: -10,
        });
        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: -55,
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['0px', '300px'],
        });

        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['150px', '150px'],
        });
      });

      test<MyTestContext>(`a double-click opens a panel that started collapsed with room from every other panel, in ${orientationProperties.orientation} orientation`, async function (assert) {
        this.renderController.reverseCollapse = false;
        let outerContainerStyle = `${orientationProperties.dimension}: 100%`;
        this.renderController.panels = [
          new PanelProperties(
            { defaultSize: 0 },
            { showResizeHandle: true, outerContainerStyle },
          ),
          new PanelProperties(
            { defaultSize: 22, minSize: 20 },
            { showResizeHandle: true, outerContainerStyle },
          ),
          new PanelProperties(
            { defaultSize: 78, collapsible: false },
            { outerContainerStyle },
          ),
        ];
        let containerSize = 300 + 2 * RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['0px', '66px', '234px'],
        });

        // The middle panel, collapsible, gives only the 2% above its minimum;
        // the last keeps half its 78% and gives 39%, so the first opens at 41%.
        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['123px', '60px', '117px'],
        });
      });

      test<MyTestContext>(`a panel a double-click opened with room from fractional sizes can still be resized, in ${orientationProperties.orientation} orientation`, async function (assert) {
        this.renderController.reverseCollapse = false;
        let outerContainerStyle = `${orientationProperties.dimension}: 100%`;
        this.renderController.panels = [
          new PanelProperties(
            { defaultSize: 0 },
            { showResizeHandle: true, outerContainerStyle },
          ),
          new PanelProperties(
            { defaultSize: 33.3333333333 },
            { showResizeHandle: true, outerContainerStyle },
          ),
          new PanelProperties(
            { defaultSize: 66.6666666667 },
            { outerContainerStyle },
          ),
        ];
        let containerSize = 300 + 2 * RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);
        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['150px', '50px', '100px'],
        });

        // Rounding the others' sizes mustn't leave the layout off 100%, which
        // would refuse this drag.
        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: -10,
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['120px', '80px', '100px'],
        });
      });

      test<MyTestContext>(`a double-click opens a panel whose default size is below its minimum at its minimum, in ${orientationProperties.orientation} orientation`, async function (assert) {
        this.renderController.reverseCollapse = false;
        this.renderController.panels[0]!.defaultSize = 10;
        this.renderController.panels[0]!.minSize = 20;
        this.renderController.panels[1]!.defaultSize = 90;
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['0px', '300px'],
        });

        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['60px', '240px'],
        });
      });

      test<MyTestContext>(`a double-click with the pointer presses a browser sends collapses a panel and reopens it at its size, in ${orientationProperties.orientation} orientation`, async function (assert) {
        this.renderController.reverseCollapse = false;
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;
        // Each click presses and releases the pointer, which starts and ends
        // a drag, before the dblclick.
        let browserDoubleClick = async () => {
          for (let click = 0; click < 2; click++) {
            await moveResizePanelHandle({
              panelIndex: 0,
              orientation: orientationProperties.orientation,
              moveDelta: [],
            });
          }
          await doubleClick('[data-test-resize-handle]');
          await waitForRerender();
        };

        await renderResizablePanelGroup(this.renderController);
        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: -10,
        });

        await browserDoubleClick();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['0px', '300px'],
        });

        await browserDoubleClick();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['150px', '150px'],
        });
      });

      test<MyTestContext>(`a double-click whose presses move the pointer a few pixels opens a collapsed panel, in ${orientationProperties.orientation} orientation`, async function (assert) {
        this.renderController.reverseCollapse = false;
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);
        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: -10,
        });
        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['0px', '300px'],
        });

        // About 3px per press, as a hand wobbles during each click. The test
        // container is drawn at half scale, so moveDelta: 2 is about 3px.
        for (let click = 0; click < 2; click++) {
          await moveResizePanelHandle({
            panelIndex: 0,
            orientation: orientationProperties.orientation,
            moveDelta: 2,
          });
        }
        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['150px', '150px'],
        });
      });

      test<MyTestContext>(`a double-tap whose taps drift about 7px opens a collapsed panel, in ${orientationProperties.orientation} orientation`, async function (assert) {
        this.renderController.reverseCollapse = false;
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);
        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: -10,
        });
        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['0px', '300px'],
        });

        // About 7px per tap, as a finger drifts; a mouse press this far is a drag.
        for (let click = 0; click < 2; click++) {
          await moveResizePanelHandle({
            panelIndex: 0,
            orientation: orientationProperties.orientation,
            moveDelta: 4.5,
            pointerType: 'touch',
          });
        }
        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['150px', '150px'],
        });
      });

      test<MyTestContext>(`a touch drag on the handle isn't taken as a pan, and the panels still scroll, in ${orientationProperties.orientation} orientation`, async function (assert) {
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);
        let handle = find('[data-boxel-panel-resize-handle-id]')!;
        assert.strictEqual(getComputedStyle(handle).touchAction, 'none');
        for (let panel of document.querySelectorAll(
          '[data-test-panel-index]',
        )) {
          assert.strictEqual(getComputedStyle(panel).touchAction, 'auto');
        }

        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: -10,
          pointerType: 'touch',
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['150px', '150px'],
        });
      });

      test<MyTestContext>(`a touch press beside the handle, inside its hit margin, isn't taken as a pan, in ${orientationProperties.orientation} orientation`, async function (assert) {
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);
        let handleRect = find(
          '[data-boxel-panel-resize-handle-id]',
        )!.getBoundingClientRect();
        let panel = find('[data-test-panel-index="0"]')!;
        // 3px before the handle, inside the 5px margin a fine pointer gets
        let point =
          orientationProperties.orientation === 'horizontal'
            ? { clientX: handleRect.x - 3, clientY: handleRect.y + 10 }
            : { clientX: handleRect.x + 10, clientY: handleRect.y - 3 };
        let touchMove = (fingers = 1) => {
          let touches = Array.from(
            { length: fingers },
            (_, identifier) =>
              new Touch({ identifier, target: panel, ...point }),
          );
          let event = new TouchEvent('touchmove', {
            bubbles: true,
            cancelable: true,
            touches,
          });
          panel.dispatchEvent(event);
          return event.defaultPrevented;
        };

        await triggerEvent(panel, 'pointerdown', {
          ...point,
          pointerType: 'touch',
        });
        assert.true(touchMove(), 'a touchmove while the handle is held');
        assert.false(touchMove(2), 'a pinch while the handle is held');

        await triggerEvent(panel, 'pointerup', { pointerType: 'touch' });
        await waitForRerender();
        assert.false(touchMove(), 'a touchmove with no handle held');
      });

      [
        { name: 'before the handle', side: 0, overflow: 'auto' },
        { name: 'before the handle', side: 0, overflow: 'hidden' },
        { name: 'before the handle', side: 0, overflow: 'clip' },
        { name: 'after the handle', side: 1, overflow: 'auto' },
      ].forEach(({ name, side, overflow }) => {
        test<MyTestContext>(`a press beside the handle on a row its panel clips with overflow ${overflow} resizes, ${name}, in ${orientationProperties.orientation} orientation`, async function (assert) {
          await renderCoverScene({ overflow });
          let moved = await dragBesideHandle({
            side,
            pressOn: '[data-test-row]',
          });
          assert.true(moved < -40, `the handle moved ${moved}px`);
        });
      });

      test<MyTestContext>(`a press on a modal over the handle doesn't resize, in ${orientationProperties.orientation} orientation`, async function (assert) {
        await renderCoverScene({ modalInset: '0' });
        let moved = await dragBesideHandle({
          side: 0,
          pressOn: '[data-test-modal]',
        });
        assert.strictEqual(moved, 0);
      });

      test<MyTestContext>(`a press on an svg icon in a modal over the handle doesn't resize, in ${orientationProperties.orientation} orientation`, async function (assert) {
        await renderCoverScene({ modalInset: '0', hasModalIcon: true });
        let moved = await dragBesideHandle({
          side: 0,
          pressOn: '[data-test-modal-icon]',
        });
        assert.strictEqual(moved, 0);
      });

      test<MyTestContext>(`a press on a popup that escapes its row's clip and covers the handle doesn't resize, in ${orientationProperties.orientation} orientation`, async function (assert) {
        await renderCoverScene({ hasPopup: true });
        let moved = await dragBesideHandle({
          side: 0,
          pressOn: '[data-test-popup]',
        });
        assert.strictEqual(moved, 0);
      });

      test<MyTestContext>(`a press on a modal that stops short of the handle resizes, in ${orientationProperties.orientation} orientation`, async function (assert) {
        // The handle starts at 146px, so this modal ends 2px before it
        await renderCoverScene({
          modalInset:
            orientationProperties.orientation === 'horizontal'
              ? '0 156px 0 0'
              : '0 0 156px 0',
        });
        let moved = await dragBesideHandle({
          side: 0,
          pressOn: '[data-test-modal]',
        });
        assert.true(moved < -40, `the handle moved ${moved}px`);
      });

      test<MyTestContext>(`a press on a modal over a handle just off screen doesn't resize, in ${orientationProperties.orientation} orientation`, async function (assert) {
        await renderCoverScene({ modalInset: '0' });
        let isHorizontal = orientationProperties.orientation === 'horizontal';
        let handle = find('[data-boxel-panel-resize-handle-id]') as HTMLElement;
        let modal = find('[data-test-modal]') as HTMLElement;
        let scene = modal.parentElement!;
        let edge = () => {
          let rect = handle.getBoundingClientRect();
          return isHorizontal ? rect.right : rect.bottom;
        };
        // The test container is scaled down
        let scale = handle.getBoundingClientRect().width / handle.offsetWidth;
        let shift = (-1 - edge()) / scale;
        scene.style.translate = isHorizontal ? `${shift}px 0` : `0 ${shift}px`;
        let before = edge();
        assert.true(before < 0 && before > -2, 'the handle ends off screen');

        let rect = handle.getBoundingClientRect();
        let point = (along: number) =>
          isHorizontal
            ? { clientX: along, clientY: rect.top + rect.height / 2 }
            : { clientX: rect.left + rect.width / 2, clientY: along };
        await triggerEvent(modal, 'pointerdown', point(2));
        await triggerEvent(modal, 'pointermove', point(2 - 50 * scale));
        await triggerEvent(modal, 'pointerup', point(2 - 50 * scale));
        await waitForRerender();
        assert.strictEqual(edge(), before, 'the handle stays put');
      });

      test<MyTestContext>(`the touchmove listener is in place before a press and gone once the last handle unregisters, in ${orientationProperties.orientation} orientation`, async function (assert) {
        // Safari treats a touchmove listener added during a touch as passive
        let { body } = document;
        let { addEventListener, removeEventListener } = body;
        let added: EventListenerOrEventListenerObject[] = [];
        let removed: EventListenerOrEventListenerObject[] = [];
        body.addEventListener = function (
          type: string,
          listener: EventListenerOrEventListenerObject,
          options?: boolean | AddEventListenerOptions,
        ) {
          if (type === 'touchmove') {
            added.push(listener);
          }
          addEventListener.call(this, type, listener, options);
        };
        body.removeEventListener = function (
          type: string,
          listener: EventListenerOrEventListenerObject,
          options?: boolean | EventListenerOptions,
        ) {
          if (type === 'touchmove' && added.includes(listener)) {
            removed.push(listener);
          }
          removeEventListener.call(this, type, listener, options);
        };
        try {
          await renderResizablePanelGroup(this.renderController);
          assert.strictEqual(
            added.length,
            1,
            'added when the handle registers',
          );

          await triggerEvent('[data-test-resize-handle]', 'pointerdown', {
            pointerType: 'touch',
          });
          await triggerEvent('[data-test-resize-handle]', 'pointerup', {
            pointerType: 'touch',
          });
          assert.strictEqual(added.length, 1, 'not added again by a press');
          assert.strictEqual(removed.length, 0, 'not removed by a press');

          await clearRender();
          assert.deepEqual(removed, added, 'removed with the last handle');
        } finally {
          body.addEventListener = addEventListener;
          body.removeEventListener = removeEventListener;
        }
      });

      test<MyTestContext>(`a drag that pulls a collapsed panel out and back keeps the size it had before it collapsed, in ${orientationProperties.orientation} orientation`, async function (assert) {
        this.renderController.reverseCollapse = false;
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);
        // From a size other than the panel's default, which a double-click
        // with nothing remembered would fall back to.
        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: -10,
        });
        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['0px', '300px'],
        });

        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: [5, 0],
          afterMove: (moveIndex) =>
            assertPanels({
              assert,
              orientation: orientationProperties.orientation,
              panelSizesInPixels:
                moveIndex === 0 ? ['15px', '285px'] : ['0px', '300px'],
            }),
        });

        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['150px', '150px'],
        });
      });

      test<MyTestContext>(`a panel dragged open forgets the size it had before an earlier collapse, in ${orientationProperties.orientation} orientation`, async function (assert) {
        this.renderController.reverseCollapse = false;
        this.renderController.panels[0]!.defaultSize = 0;
        this.renderController.panels[0]!.minSize = 15;
        this.renderController.panels[1]!.defaultSize = 100;
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);
        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: 15,
        });
        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['0px', '300px'],
        });

        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: 20,
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['60px', '240px'],
        });

        // A change to the panels lays them out at their default sizes again,
        // which collapses the first one without remembering a size.
        this.renderController.panels[1]!.isHidden = true;
        await waitForRerender();
        this.renderController.panels[1]!.isHidden = false;
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['0px', '300px'],
        });

        // It opens at its minimum, not at the 30% it had before the
        // double-click collapsed it.
        await doubleClick('[data-test-resize-handle]');
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['45px', '255px'],
        });
      });

      test<MyTestContext>(`it can lay out panels with a defined maxSize and ${orientationProperties.orientation} orientation`, async function (assert) {
        this.renderController.panels[0]!.maxSize = 80;
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);

        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['180px', '120px'],
        });

        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: 10,
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['210px', '90px'],
        });

        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: 10,
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['240px', '60px'],
        });

        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: 10,
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['240px', '60px'],
        });
      });

      test<MyTestContext>(`it can recalculate the panels with ${orientationProperties.orientation} orientation if a panel is hidden`, async function (assert) {
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);

        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['180px', '120px'],
        });

        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: 10,
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['210px', '90px'],
        });

        this.renderController.panels[1]!.isHidden = true;
        await waitForRerender();
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['300px'],
        });
      });

      test<MyTestContext>(`it stops expanding/shrinking panels with ${orientationProperties.orientation} orientation if cursor is not in the right position`, async function (assert) {
        let containerSize = 300 + RESIZE_HANDLE_WIDTH;
        this.renderController.containerStyle = `
          ${orientationProperties.dimension}: ${containerSize}px;
        `;

        await renderResizablePanelGroup(this.renderController);

        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['180px', '120px'],
        });

        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: 10,
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['210px', '90px'],
        });

        await moveResizePanelHandle({
          panelIndex: 0,
          orientation: orientationProperties.orientation,
          moveDelta: 10,
          hitAreaMargin: RESIZE_HANDLE_WIDTH + 25, // Put cursor outside the right hit area
        });
        assertPanels({
          assert,
          orientation: orientationProperties.orientation,
          panelSizesInPixels: ['210px', '90px'],
        });
      });
    },
  );
});

function waitForRerender() {
  return new Promise(function (resolve) {
    setTimeout(resolve, 100);
  });
}
