import { Agentation } from 'agentation';
import { openInterfaceNotesMenuFromSend } from './InterfaceNotesMenu';
import { useNotesTopLayer, useTopLayerContainer } from './topLayer';
import { recordAdd, recordClear, recordDelete, recordUpdate, useInterfaceNotes } from './interfaceNotesStore';

/**
 * The toolbar for this page's notes; `appName` is the name Agentation shows and copies.
 * The toolbar is a top-layer popover, kept above the page's menus and dialogs (`topLayer.ts`).
 */
export function AgentationHost({ appName }: { appName: string }): JSX.Element | null {
  useNotesTopLayer();
  const portalContainer = useTopLayerContainer();
  const { ready, epoch } = useInterfaceNotes();
  if (!ready) return null;
  return (
    <Agentation
      key={epoch}
      appName={appName}
      portalContainer={portalContainer}
      onAnnotationAdd={recordAdd}
      onAnnotationUpdate={recordUpdate}
      onAnnotationDelete={recordDelete}
      onAnnotationsClear={recordClear}
      onSubmit={openInterfaceNotesMenuFromSend}
    />
  );
}
