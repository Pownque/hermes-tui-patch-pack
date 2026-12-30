import { Event } from './event.js'

/**
 * LOCAL PATCH (agent-viewer-fixes, item 1): mouse-wheel notch event. Fired by
 * dispatchWheel at the pointer's screen coordinates when a SGR wheel code
 * (ESC[<64;col;rowM wheel-up / ESC[<65;col;rowM wheel-down) is hit-tested
 * against the rendered tree, so a scroll gesture reaches ONLY the pane under
 * the pointer. Bubbles from the deepest hit node up through parentNode like
 * ClickEvent; call stopImmediatePropagation() to mark the notch consumed —
 * the caller (App.processKeysInBatch) then skips the coordinate-less
 * inputEmitter broadcast so the global scroll handlers can't double-scroll.
 *
 * Not exported from the package entry point (same treatment as ClickEvent /
 * MouseEvent): consumers type it structurally via the @hermes/ink shim.
 */
export class WheelEvent extends Event {
  /** 0-indexed screen column of the wheel notch */
  readonly col: number
  /** 0-indexed screen row of the wheel notch */
  readonly row: number
  /**
   * Scroll direction: +1 = wheel down (list offset increases), -1 = wheel up.
   * Mirrors the sign convention of the legacy wheelUp/wheelDown keys.
   */
  readonly delta: number
  /**
   * Wheel column relative to the current handler's Box (col - box.x).
   * Recomputed by dispatchWheel before each handler fires.
   */
  localCol = 0
  /** Wheel row relative to the current handler's Box (row - box.y). */
  localRow = 0

  constructor(col: number, row: number, delta: number) {
    super()
    this.col = col
    this.row = row
    this.delta = delta
  }
}