import fs from 'node:fs';
import path from 'node:path';

/**
 * Preloaded into a storage slice: kills it, or hangs it, at one point in the
 * disposal of one release. A fault leaves the file `marker` behind and happens
 * only while that file does not exist.
 */
const fault = process.env.MANDIBLE_TEST_STORAGE_FAULT && JSON.parse(process.env.MANDIBLE_TEST_STORAGE_FAULT);
if (fault && !fs.existsSync(fault.marker)) {
  const { root, point, action, marker } = fault;
  const metadata = path.join(root, 'metadata.json');
  const receipt = path.join(path.dirname(root), '.receipts', `${path.basename(root)}.json`);
  const reach = reached => {
    if (reached !== point) return;
    fs.writeFileSync(marker, String(process.pid));
    if (action === 'kill') process.kill(process.pid, 'SIGKILL');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  };
  const { renameSync, rmSync, unlinkSync } = fs;
  fs.renameSync = (from, to) => {
    renameSync(from, to);
    if (to === metadata) reach('marked');
    if (to === receipt) reach(JSON.parse(fs.readFileSync(to, 'utf8')).cleanup === 'completed' ? 'cleanup recorded' : 'receipt saved');
  };
  fs.rmSync = (target, options) => {
    if (point === 'files partly removed' && target.startsWith(`${root}${path.sep}`)) {
      rmSync(fs.readdirSync(target, { recursive: true }).map(name => path.join(target, name)).find(file => fs.statSync(file).isFile()));
      reach(point);
    }
    return rmSync(target, options);
  };
  fs.unlinkSync = file => { unlinkSync(file); if (file === metadata) reach('metadata removed'); };
}
