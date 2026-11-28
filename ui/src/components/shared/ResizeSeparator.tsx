import { useLayoutEffect, useRef } from 'preact/hooks';
import type { PaneLayout } from '@window-shell/browser/layout';
import { installSeparator, separatorValues } from '@window-shell/browser/separator';

export function ResizeSeparator(props: {
  className: string;
  label: string;
  controls: string;
  direction: 1 | -1;
  layout: PaneLayout;
  onPreview: (size: number | null) => void;
  onResize: (size: number) => void;
}): JSX.Element {
  const element = useRef<HTMLDivElement>(null);
  const current = useRef(props);
  current.current = props;
  const { className, label, controls, direction, layout } = props;
  useLayoutEffect(() => installSeparator(element.current!, {
    axis: 'x',
    direction,
    layout: () => current.current.layout,
    onPreview: (size) => current.current.onPreview(size),
    onResize: (size) => current.current.onResize(size),
  }), [direction]);
  return <div ref={element} className={`shell-separator ${className}`} role="separator" tabIndex={0}
    aria-label={label} aria-controls={controls} {...separatorValues(layout, 'x')} />;
}
