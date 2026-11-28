import type { AppHistoryNavigation } from '../../ui/src/app-history';
import type { MandibleCommand } from '../../ui/src/commands';

/** The commands the app frame's controls run, as the app declares them, for frame fixtures. */
export function frameCommands({
  navigation = { canBack: true, canForward: true, back: () => window.history.back(), forward: () => window.history.forward() },
  viewSidebarOpen = false,
  onViewSidebarToggle = () => undefined,
  rightSidebarLabel = 'Preview',
  rightSidebarOpen = false,
  onRightSidebarOpenChange = () => undefined,
}: {
  navigation?: Pick<AppHistoryNavigation, 'canBack' | 'canForward' | 'back' | 'forward'>;
  viewSidebarOpen?: boolean;
  onViewSidebarToggle?(): void;
  rightSidebarLabel?: string;
  rightSidebarOpen?: boolean;
  onRightSidebarOpenChange?(open: boolean): void;
} = {}): Record<'back' | 'forward' | 'viewSidebar' | 'rightSidebar', MandibleCommand> {
  return {
    back: { id: 'history.back', title: 'Back', enabled: navigation.canBack, run: navigation.back } as MandibleCommand,
    forward: { id: 'history.forward', title: 'Forward', enabled: navigation.canForward, run: navigation.forward } as MandibleCommand,
    viewSidebar: {
      id: 'sidebar.view', title: viewSidebarOpen ? 'Hide view sidebar' : 'Show view sidebar', enabled: true, run: onViewSidebarToggle,
    },
    rightSidebar: {
      id: 'sidebar.right', title: `${rightSidebarOpen ? 'Hide' : 'Show'} ${rightSidebarLabel}`, enabled: true,
      run: () => onRightSidebarOpenChange(!rightSidebarOpen),
    },
  };
}
