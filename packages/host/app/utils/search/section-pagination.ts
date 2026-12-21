import { tracked } from '@glimmer/tracking';

import {
  SECTION_DISPLAY_LIMIT_FOCUSED,
  SECTION_DISPLAY_LIMIT_UNFOCUSED,
  SECTION_SHOW_MORE_INCREMENT,
} from '@cardstack/host/components/search/constants';

// Rounds `count` up to whole rows of `columns` tiles, but never past the
// first server page, which would fetch another page only to fill a row.
function toWholeRows(count: number, columns: number): number {
  let rounded = Math.ceil(count / columns) * columns;
  return Math.max(count, Math.min(rounded, SECTION_DISPLAY_LIMIT_FOCUSED));
}

/**
 * Manages pagination and focus state for search result sections.
 *
 * Tracks which section is focused ("Show Only"), how many cards
 * are displayed per section, and handles "Show More" increments.
 * In grid view (`isGrid`) an unfocused section's count is rounded up to
 * whole rows of the measured column count, so a wide screen shows a full row
 * before "Show More", and "Show More" reveals one more row.
 */
export class SectionPagination {
  @tracked focusedSection: string | null;
  @tracked displayedCounts: Record<string, number> = {};
  // Tiles per row the grid view last measured; 0 until it has.
  @tracked columns = 0;

  constructor(initialFocusedSection?: string | null) {
    this.focusedSection = initialFocusedSection ?? null;
  }

  getDisplayedCount = (
    sectionId: string,
    totalCount: number,
    isGrid = false,
  ): number => {
    const columns = isGrid ? this.columns : 0;
    const isFocused = this.focusedSection === sectionId;
    const initialLimit = isFocused
      ? SECTION_DISPLAY_LIMIT_FOCUSED
      : SECTION_DISPLAY_LIMIT_UNFOCUSED;
    const current = this.displayedCounts[sectionId] ?? initialLimit;
    // A focused section shows its first server page whole, so only an
    // unfocused one is rounded up to fill its last row.
    const shown =
      isFocused || !columns ? current : toWholeRows(current, columns);
    return Math.min(shown, totalCount);
  };

  // How many results "Show More" reveals: one row in the grid view.
  showMoreStep(isGrid = false): number {
    return (isGrid && this.columns) || SECTION_SHOW_MORE_INCREMENT;
  }

  setColumns(columns: number): void {
    if (columns !== this.columns) {
      this.columns = columns;
    }
  }

  showMore(sectionId: string, totalCount: number, isGrid = false): void {
    const current = this.getDisplayedCount(sectionId, totalCount, isGrid);
    const next = Math.min(current + this.showMoreStep(isGrid), totalCount);
    this.displayedCounts = {
      ...this.displayedCounts,
      [sectionId]: next,
    };
  }

  focus(sectionId: string | null): void {
    this.focusedSection = sectionId;
    if (sectionId) {
      const current = this.displayedCounts[sectionId] ?? 0;
      if (current < SECTION_DISPLAY_LIMIT_FOCUSED) {
        this.displayedCounts = {
          ...this.displayedCounts,
          [sectionId]: SECTION_DISPLAY_LIMIT_FOCUSED,
        };
      }
    }
  }

  isCollapsed(sectionId: string): boolean {
    return !!this.focusedSection && this.focusedSection !== sectionId;
  }
}
