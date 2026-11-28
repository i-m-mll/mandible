// @vitest-environment jsdom
import Anser from 'anser';
import { useState } from 'react';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { act, cleanup, render, waitFor } from './helpers/dom.js';
import { ConsoleOutput } from '../ui/src/components/console/ConsoleOutput';
import { appendConsoleOutput, consoleOutputFromText, createConsoleFold, EMPTY_CONSOLE_OUTPUT, type ConsoleOutput as ConsoleOutputData } from '../ui/src/components/console/console-output';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function Pane({ output }: { output: ConsoleOutputData }) {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  return <div ref={setScroller} data-scroller="">
    <ConsoleOutput output={output} scroller={scroller} holdFollow={false} />
  </div>;
}

it('mounts a bounded window of a 50,000-line output and renders only the lines an append adds', async () => {
  const isScroller = (node: HTMLElement) => node.hasAttribute('data-scroller');
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function(this: HTMLElement) { return isScroller(this) ? 600 : 18; });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function(this: HTMLElement) { return isScroller(this) ? 600 : 18; });
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function(this: HTMLElement) { return isScroller(this) ? parseFloat((this.firstElementChild as HTMLElement).style.height) : 18; });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value(this: HTMLElement, options: ScrollToOptions) {
    this.scrollTop = Math.max(0, Math.min(Number(options.top ?? this.scrollTop), this.scrollHeight - this.clientHeight));
    this.dispatchEvent(new Event('scroll'));
  } });
  onTestFinished(() => { delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo; });
  const output = consoleOutputFromText(Array.from({ length: 50_000 }, (_, line) => `\x1b[32mline ${line}\x1b[0m`).join('\n') + '\n');
  const view = render(<Pane output={output} />);
  act(() => document.querySelector<HTMLElement>('[data-scroller]')!.scrollTo({ top: Number.MAX_SAFE_INTEGER }));
  const lines = () => [...document.querySelectorAll<HTMLElement>('.console-output__line')];
  await waitFor(() => expect(lines().at(-1)?.textContent).toBe('line 49999'));
  const before = lines();
  expect(before.length).toBeGreaterThan(0);
  expect(before.length).toBeLessThan(100);
  expect(before.at(-1)?.textContent).toBe('line 49999');

  const parse = vi.spyOn(Anser, 'ansiToJson');
  view.rerender(<Pane output={appendConsoleOutput(output, 'line 50000\n')} />);
  await waitFor(() => expect(lines().at(-1)?.textContent).toBe('line 50000'));
  const after = lines();
  expect(after.length).toBeLessThan(100);
  expect(after.at(-1)?.textContent).toBe('line 50000');
  expect(parse.mock.calls.map(([text]) => text)).toEqual(['line 50000']);
  const kept = before.filter(node => node.isConnected);
  expect(kept.length).toBeGreaterThan(0);
  expect(kept.every(node => after.includes(node))).toBe(true);
});

it('folds each line of a stream once as chunks arrive, and starts over for a new stream', () => {
  const visited: string[] = [];
  const fold = createConsoleFold((count: number, line: string) => { visited.push(line); return count + 1; }, 0);
  let output = EMPTY_CONSOLE_OUTPUT;
  for (const chunk of ['a\nb\n', 'c\n']) {
    output = appendConsoleOutput(output, chunk);
    fold(output);
  }
  expect(fold(output)).toBe(3);
  expect(visited).toEqual(['a', 'b', 'c']);
  expect(fold(appendConsoleOutput(output, 'd'))).toBe(4);
  visited.length = 0;
  expect(fold(consoleOutputFromText('x\ny\n'))).toBe(2);
  expect(visited).toEqual(['x', 'y']);
});
