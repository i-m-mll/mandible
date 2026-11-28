/**
 * Append-only console output. Snapshots share one line buffer: appending to the
 * newest snapshot pushes onto it in place, so an append costs the chunk, not
 * the output. Every line keeps its absolute index for its whole lifetime, so a
 * renderer keyed by it never re-renders a line that already arrived.
 */
export interface ConsoleOutput {
  readonly buffer: string[];
  /** Absolute index of `buffer[0]`. */
  readonly base: number;
  readonly start: number;
  readonly end: number;
  /** Text after the last newline. */
  readonly partial: string;
}

export const MAX_CONSOLE_LINES = 100_000;

export const EMPTY_CONSOLE_OUTPUT: ConsoleOutput = { buffer: [], base: 0, start: 0, end: 0, partial: '' };

/** A carriage return redraws its line, as in a terminal: keep what was written last. */
function settleLine(text: string): string {
  const body = text.endsWith('\r') ? text.slice(0, -1) : text;
  const redraw = body.lastIndexOf('\r');
  return redraw < 0 ? body : body.slice(redraw + 1);
}

export function appendConsoleOutput(output: ConsoleOutput, chunk: string): ConsoleOutput {
  if (!chunk) return output;
  const pieces = (output.partial + chunk).split('\n');
  const partial = settleLine(pieces.pop() ?? '');
  if (pieces.length === 0) return { ...output, partial };
  let { buffer, base, start } = output;
  if (output.end !== buffer.length) buffer = buffer.slice(0, output.end);
  for (const piece of pieces) buffer.push(settleLine(piece));
  const end = buffer.length;
  start = Math.max(start, end - MAX_CONSOLE_LINES);
  if (start >= MAX_CONSOLE_LINES) {
    buffer = buffer.slice(start);
    base += start;
    return { buffer, base, start: 0, end: buffer.length, partial };
  }
  return { buffer, base, start, end, partial };
}

export function consoleOutputFromText(text: string): ConsoleOutput {
  return appendConsoleOutput(EMPTY_CONSOLE_OUTPUT, text);
}

export function consoleRowCount(output: ConsoleOutput): number {
  return output.end - output.start + (output.partial ? 1 : 0);
}

export function consoleRow(output: ConsoleOutput, row: number): string {
  const index = output.start + row;
  return index < output.end ? output.buffer[index] : output.partial;
}

/** Stable identity of a row: its absolute line index. */
export function consoleRowKey(output: ConsoleOutput, row: number): number {
  return output.base + output.start + row;
}

export function* consoleLines(output: ConsoleOutput): Generator<string> {
  for (let index = output.start; index < output.end; index += 1) yield output.buffer[index];
  if (output.partial) yield output.partial;
}
