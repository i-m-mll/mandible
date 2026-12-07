import { describe, expect, it } from 'vitest';
import { commentPlacement } from '../ui/src/components/shared/comment-margin';

const card = { gap: 8, minCard: 192, maxCard: 256 };

describe('commentPlacement', () => {
  it('opens threads as a popover when the margin cannot hold the gap and a minimum card', () => {
    expect(commentPlacement({ ...card, textRight: 1000, paneRight: 1199 })).toEqual({ kind: 'popover' });
    expect(commentPlacement({ ...card, textRight: 1000, paneRight: 1000 })).toEqual({ kind: 'popover' });
  });

  it('fills the margin between the minimum and maximum card width', () => {
    expect(commentPlacement({ ...card, textRight: 1000, paneRight: 1200 })).toEqual({ kind: 'margin', cardWidth: 192 });
    expect(commentPlacement({ ...card, textRight: 1000, paneRight: 1230 })).toEqual({ kind: 'margin', cardWidth: 222 });
    expect(commentPlacement({ ...card, textRight: 1000, paneRight: 1600 })).toEqual({ kind: 'margin', cardWidth: 256 });
  });
});
