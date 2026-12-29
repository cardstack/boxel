// The columns a grid lays out, as CSS resolved them.
export function gridColumnCount(grid: HTMLElement): number {
  let columns = getComputedStyle(grid).gridTemplateColumns;
  return columns && columns !== 'none' ? columns.split(' ').length : 0;
}
