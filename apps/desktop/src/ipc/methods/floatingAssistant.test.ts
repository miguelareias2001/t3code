import { describe, expect, it } from "vite-plus/test";

import {
  clampAnchorPosition,
  computeFloatingOverlayLayout,
  defaultAnchorPosition,
} from "./floatingAssistant.ts";

describe("floatingAssistant overlay layout", () => {
  const workArea = { x: 0, y: 25, width: 1440, height: 875 };

  it("places default anchor in the bottom-right corner inside workArea", () => {
    const anchor = defaultAnchorPosition(workArea, 52);
    expect(anchor).toEqual({ x: 1440 - 52 - 16, y: 25 + 875 - 52 - 16 });
  });

  it("clamps anchor positions inside the display workArea", () => {
    expect(clampAnchorPosition({ x: -200, y: -50 }, workArea, 52)).toEqual({
      x: 16,
      y: 25 + 16,
    });
    expect(clampAnchorPosition({ x: 5000, y: 5000 }, workArea, 52)).toEqual({
      x: 1440 - 52 - 16,
      y: 25 + 875 - 52 - 16,
    });
  });

  it("keeps the mascot anchored at the exact same screen coordinates when opening above", () => {
    const anchor = { x: 1300, y: 780 };
    const closed = computeFloatingOverlayLayout({
      anchor,
      workArea,
      open: false,
      minimized: false,
    });
    const opened = computeFloatingOverlayLayout({
      anchor,
      workArea,
      open: true,
      minimized: false,
    });

    expect(opened.placement).toBe("top");
    expect(closed.bounds.width).toBe(68);
    expect(closed.bounds.height).toBe(68);
    // Mascot screen X = winX + edgePadding (8) + mascotOffsetX
    expect(opened.bounds.x + 8 + opened.mascotOffsetX).toBe(anchor.x);
    // Mascot screen Y when placement="top" = winY + height - edgePadding (8) - mascotSize
    expect(opened.bounds.y + opened.bounds.height - 8 - opened.mascotSize).toBe(anchor.y);
  });

  it("opens the popover below when near the top of the screen while keeping mascot anchored", () => {
    const anchor = { x: 120, y: 45 };
    const opened = computeFloatingOverlayLayout({
      anchor,
      workArea,
      open: true,
      minimized: false,
    });

    expect(opened.placement).toBe("bottom");
    expect(opened.bounds.x + 8 + opened.mascotOffsetX).toBe(anchor.x);
    expect(opened.bounds.y + 8).toBe(anchor.y);
    expect(opened.bounds.x).toBeGreaterThanOrEqual(workArea.x + 8);
  });
});
