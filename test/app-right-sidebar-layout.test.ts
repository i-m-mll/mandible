import { describe, expect, it } from 'vitest';
import { overlayDrawer, resolveAppFrameGeometry } from '../ui/src/app-shell';

describe('app sidebar layout', () => {
  const left = { open: true, width: 320, minWidth: 260 };
  const right = { open: true, width: 420, minWidth: 360 };
  const layout = (viewportWidth: number) => resolveAppFrameGeometry({
    viewportWidth, railWidth: 45, navigationWidth: 195, viewSidebar: left, rightSidebar: right,
  });

  it('derives a fold at narrow startup and restores both exact widths', () => {
    expect(layout(600)).toMatchObject({
      left: { open: true, size: 300 }, right: { open: false, size: 0 },
    });
    expect(layout(1280)).toMatchObject({
      left: { open: true, size: 320 }, right: { open: true, size: 420 },
    });
    expect(layout(400)).toMatchObject({
      left: { open: false }, right: { open: false },
    });
    expect(layout(1280).right.size).toBe(right.width);
  });

  it('keeps a deliberate narrow reveal within the workspace', () => {
    expect(overlayDrawer(420, 300)).toEqual({
      open: true, size: 300, min: 300, max: 300, presentation: 'overlay',
    });
    expect(right).toEqual({ open: true, width: 420, minWidth: 360 });
  });

  it('respects the measured chrome minimum and applies the same resize bounds', () => {
    const bounded = resolveAppFrameGeometry({
      viewportWidth: 1280, railWidth: 45, navigationWidth: 395,
      viewSidebar: left, rightSidebar: { ...right, maxWidth: 500 },
    });
    expect(bounded.left).toMatchObject({ size: 350, min: 350 });
    expect(bounded.right).toMatchObject({ min: 360, size: 420, max: 500 });
  });
});
