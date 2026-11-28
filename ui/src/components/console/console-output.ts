/**
 * Append-only console output. Snapshots share one line buffer: appending to the
 * newest snapshot pushes onto it in place, so an append costs the chunk, not
 * the output. Every line keeps its absolute index for its whole lifetime, so a
 * renderer keyed by it never re-renders a line that already arrived.
 */
export interface ConsoleOutput {
  /** Identity of the stream; kept when the buffer is compacted. */
  readonly stream: object;
  readonly buffer: string[];
  /** Absolute index of `buffer[0]`. */
  readonly base: number;
  readonly start: number;
  readonly end: number;
  /** Text after the last newline. */
  readonly partial: string;
}

export const MAX_CONSOLE_LINES = 100_000;

export const EMPTY_CONSOLE_OUTPUT: ConsoleOutput = { stream: {}, buffer: [], base: 0, start: 0, end: 0, partial: '' };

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
  const stream = output.end === 0 ? {} : output.stream;
  if (pieces.length === 0) return { ...output, stream, partial };
  let { buffer, base, start } = output;
  if (output.end === 0) buffer = [];
  else if (output.end !== buffer.length) buffer = buffer.slice(0, output.end);
  for (const piece of pieces) buffer.push(settleLine(piece));
  const end = buffer.length;
  start = Math.max(start, end - MAX_CONSOLE_LINES);
  if (start >= MAX_CONSOLE_LINES) {
    buffer = buffer.slice(start);
    base += start;
    return { stream, buffer, base, start: 0, end: buffer.length, partial };
  }
  return { stream, buffer, base, start, end, partial };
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

/**
 * Folds `step` over a stream's lines, visiting each complete line once as it
 * arrives. The trailing partial line is folded into the result but not kept.
 */
export function createConsoleFold<S>(step: (state: S, line: string) => S, initial: S): (output: ConsoleOutput) => S {
  let folded: { stream: object; end: number; state: S } | null = null;
  return output => {
    const first = output.base + output.start;
    const end = output.base + output.end;
    let acc = folded && folded.stream === output.stream && folded.end <= end ? folded : { stream: output.stream, end: first, state: initial };
    if (acc.end < end) {
      let state = acc.state;
      for (let index = Math.max(acc.end, first); index < end; index += 1) state = step(state, output.buffer[index - output.base]);
      acc = { stream: output.stream, end, state };
    }
    folded = acc;
    return output.partial ? step(acc.state, output.partial) : acc.state;
  };
}
