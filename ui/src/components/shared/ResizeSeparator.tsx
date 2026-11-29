import { useLayoutEffect, useRef } from 'react';
import type { PaneLayout } from '@window-shell/browser/layout';
import { installSeparator, separatorValues } from '@window-shell/browser/separator';

export function ResizeSeparator(props: {
  className: string;
  label: string;
  controls: string;
  /** `x` resizes a width, `y` a height. */
  axis?: 'x' | 'y';
  direction: 1 | -1;
  layout: PaneLayout;
  onPreview: (size: number | null) => void;
  onResize: (size: number) => void;
}): JSX.Element {
  const element = useRef<HTMLDivElement>(null);
  const current = useRef(props);
  current.current = props;
  const { className, label, controls, direction, layout, axis = 'x' } = props;
  useLayoutEffect(() => installSeparator(element.current!, {
    axis,
    direction,
    layout: () => current.current.layout,
    onPreview: (size) => current.current.onPreview(size),
    onResize: (size) => current.current.onResize(size),
  }), [axis, direction]);
  return <div ref={element} className={`shell-separator ${className}`} role="separator" tabIndex={0}
    aria-label={label} aria-controls={controls} {...separatorValues(layout, axis)} />;
}
