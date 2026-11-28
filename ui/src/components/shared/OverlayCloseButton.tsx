import { Icon } from '../icons/Icon';

export function OverlayCloseButton({
  label,
  onClick,
}: {
  label: string;
  onClick: () => void;
}): JSX.Element {
  return (
    <button type="button" className="overlay-close-button" aria-label={label} onClick={onClick}>
      <Icon name="close" />
    </button>
  );
}
