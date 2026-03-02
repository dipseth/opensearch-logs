/**
 * Auto-layout grid for OSD dashboard panels.
 *
 * OSD uses a 48-column grid. This class tracks a cursor that wraps
 * automatically and provides newRow() for visual separation between sections.
 */

export interface PanelPosition {
  x: number;
  y: number;
  w: number;
  h: number;
}

const GRID_WIDTH = 48;

export class GridLayout {
  private x = 0;
  private y = 0;
  private rowHeight = 0;

  /** Add a panel of the given size. Returns its position. */
  add(w: number, h: number): PanelPosition {
    if (this.x + w > GRID_WIDTH) {
      this.x = 0;
      this.y += this.rowHeight;
      this.rowHeight = 0;
    }
    const pos: PanelPosition = { x: this.x, y: this.y, w, h };
    this.x += w;
    this.rowHeight = Math.max(this.rowHeight, h);
    return pos;
  }

  /** Start a new row (flush current row height). */
  newRow(): void {
    if (this.x > 0) {
      this.x = 0;
      this.y += this.rowHeight;
      this.rowHeight = 0;
    }
  }
}
