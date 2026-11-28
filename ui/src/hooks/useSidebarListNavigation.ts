import { useRef, type KeyboardEventHandler } from 'react';

type SidebarListNavigationOptions<T> = {
  items: readonly T[];
  getKey: (item: T) => string;
  selectedKey: string | null;
  onSelect: (item: T) => void;
};

type SidebarListItemNavigationProps = {
  ref: (element: HTMLElement | null) => void;
  tabIndex: number;
  'aria-current': 'true' | undefined;
  onKeyDown: KeyboardEventHandler<HTMLElement>;
};

export function useSidebarListNavigation<T>(
  options: SidebarListNavigationOptions<T>,
): {
  getItemNavigationProps: (item: T, index: number) => SidebarListItemNavigationProps;
} {
  const itemRefs = useRef(new Map<string, HTMLElement>());
  /** The row keyboard navigation moved to before it was mounted; it takes focus when it mounts. */
  const pendingFocusRef = useRef<string | null>(null);

  const getItemNavigationProps = (item: T, index: number): SidebarListItemNavigationProps => {
    const key = options.getKey(item);
    const selected = options.selectedKey === key;
    return {
      ref: (element) => {
        if (element) {
          itemRefs.current.set(key, element);
          if (pendingFocusRef.current === key) {
            pendingFocusRef.current = null;
            element.focus({ preventScroll: true });
            element.scrollIntoView?.({ block: 'nearest' });
          }
        } else {
          itemRefs.current.delete(key);
        }
      },
      tabIndex: selected || (options.selectedKey === null && index === 0) ? 0 : -1,
      'aria-current': selected ? 'true' : undefined,
      onKeyDown: (event) => {
        let nextIndex: number | null = null;
        if (event.key === 'ArrowDown') nextIndex = Math.min(index + 1, options.items.length - 1);
        if (event.key === 'ArrowUp') nextIndex = Math.max(index - 1, 0);
        if (event.key === 'Home') nextIndex = 0;
        if (event.key === 'End') nextIndex = options.items.length - 1;
        if (nextIndex === null || nextIndex < 0) return;
        event.preventDefault();
        if (nextIndex === index) return;
        const nextItem = options.items[nextIndex];
        options.onSelect(nextItem);
        const nextKey = options.getKey(nextItem);
        const nextElement = itemRefs.current.get(nextKey);
        pendingFocusRef.current = nextElement ? null : nextKey;
        nextElement?.focus({ preventScroll: true });
        nextElement?.scrollIntoView?.({ block: 'nearest' });
      },
    };
  };

  return { getItemNavigationProps };
}
