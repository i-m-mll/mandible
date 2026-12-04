/**
 * Answers the `ps` queries that process records make (`pid=,lstart=` rows,
 * `lstart=` alone, and `lstart=` with `command=`) from `starts`: each live PID's
 * `lstart` as `ps` prints it in C and UTC. Every caller reads that text, so a
 * record's `startedAt` is it. Null for any other `ps` query.
 */
export function answerProcessStarts(args: readonly string[], starts: ReadonlyMap<number, string>) {
  const pids = (args[args.indexOf('-p') + 1] ?? '').split(',').map(Number);
  const columns = args.filter((_, index) => args[index - 1] === '-o').join(',');
  const live = pids.filter(pid => starts.has(pid));
  const answer = (rows: string[]) => ({ status: rows.length ? 0 : 1, stdout: rows.join('\n'), stderr: '' });
  if (columns === 'pid=,lstart=') return answer(live.map(pid => `${pid} ${starts.get(pid)}`));
  if (columns === 'lstart=') return answer(live.map(pid => starts.get(pid)!));
  if (columns === 'lstart=,command=') return answer(live.map(pid => `${starts.get(pid)} fixture-command`));
  return null;
}

/** `instant` as `ps` prints `lstart` in C and UTC. */
export function lstart(instant: string | number | Date): string {
  const date = new Date(instant);
  const [weekday, month, day, time, year] = [date.toUTCString().slice(0, 3), date.toUTCString().slice(8, 11),
    String(date.getUTCDate()).padStart(2, ' '), date.toISOString().slice(11, 19), date.getUTCFullYear()];
  return `${weekday} ${month} ${day} ${time} ${year}`;
}

/** The UTC instant of a C, UTC `lstart`, as process records hold it. */
export const instantOf = (text: string) => new Date(`${text} UTC`).toISOString().replace(/\.\d{3}Z$/, '.000Z');
