import { installTooltips } from "@window-shell/browser/tooltip";
import { useLayoutEffect } from "preact/hooks";

export { appTip } from "@window-shell/browser/tooltip";

export function AppHoverTips(): null {
  useLayoutEffect(() => installTooltips(), []);
  return null;
}
