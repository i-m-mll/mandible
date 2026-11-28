// The UI writes `JSX.Element` unqualified. React scopes its JSX namespace to
// its own module, so bind it once here instead of importing it in ninety files.
import type { JSX as ReactJSX } from 'react';

declare global {
  export import JSX = ReactJSX;
}

// Inline styles set the UI's custom properties.
declare module 'react' {
  interface CSSProperties {
    [property: `--${string}`]: string | number | undefined;
  }
}
