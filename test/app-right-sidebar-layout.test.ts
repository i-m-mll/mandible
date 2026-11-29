import { describe, expect, it } from 'vitest';
import { overlayDrawer, resolveAppFrameGeometry, STACKED_VIEW_SIDEBAR_MAIN_WIDTH } from '../ui/src/app-shell';

describe('app sidebar layout', () => {
  const left = { open: true, width: 320, minWidth: 260 };
  const right = { open: true, width: 420, minWidth: 360 };
  const layout = (viewportWidth: number) => resolveAppFrameGeometry({
    viewportWidth, railWidth: 45, navigationWidth: 195, viewSidebar: left, rightSidebar: right,
  });

  it('derives a fold at narrow startup and restores both exact widths', () => {
    expect(layout(600)).toMatchObject({
      left: { open: true, size: 295, presentation: 'dock' }, right: { open: false, size: 0 },
    });
    expect(layout(1280)).toMatchObject({
      left: { open: true, size: 320 }, right: { open: true, size: 420 },
    });
    expect(layout(1280).right.size).toBe(right.width);
  });

  it('stacks the view sidebar when the main area would be narrower than the floor, and restores its width', () => {
    const narrowest = 45 + left.minWidth + STACKED_VIEW_SIDEBAR_MAIN_WIDTH;
    expect(layout(narrowest).left).toMatchObject({ open: true, size: left.minWidth, presentation: 'dock' });
    expect(layout(narrowest - 1).left).toMatchObject({ open: true, size: 0, presentation: 'stacked' });
    expect(layout(400)).toMatchObject({ left: { presentation: 'stacked' }, right: { open: false } });
    expect(layout(narrowest + 200).left).toMatchObject({ size: left.width, presentation: 'dock' });
    for (const viewportWidth of [1280, 1600, 2400]) expect(layout(viewportWidth).left.presentation).toBe('dock');
  });

  it('gives a stacked view sidebar\'s width to the right sidebar', () => {
    const viewportWidth = 45 + left.minWidth + STACKED_VIEW_SIDEBAR_MAIN_WIDTH - 1;
    const alone = resolveAppFrameGeometry({ viewportWidth, railWidth: 45, navigationWidth: 195, viewSidebar: null, rightSidebar: right });
    expect(layout(viewportWidth).right).toEqual(alone.right);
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
