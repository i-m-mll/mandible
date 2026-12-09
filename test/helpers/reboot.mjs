import fs from 'node:fs';

const STAT_FUNCTIONS = ['statSync', 'lstatSync', 'fstatSync'];
const same = dev => dev;

/**
 * Run `operation` while every stat in this process reports `device(st_dev)` in place of the
 * real device number. Nothing on disk changes, so records written outside the call keep the
 * values they were written with.
 */
export async function withDevice(device, operation) {
  const originals = STAT_FUNCTIONS.map(name => [name, fs[name]]);
  const mapped = stat => stat && new Proxy(stat, {
    get(target, key) {
      if (key === 'dev') return device(target.dev);
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  for (const [name, original] of originals) fs[name] = (...args) => mapped(original(...args));
  try { return await operation(); } finally { for (const [name, original] of originals) fs[name] = original; }
}

/**
 * The two states a persisted identity can be read in after this change. `rebooted`: records
 * were written in one boot and are read in another, as macOS assigns each mount a new `st_dev`
 * at boot. `undeviced`: records were written without `dev`, as the constructor will write them.
 */
export const bootVariants = [
  { name: 'rebooted', write: same, read: dev => dev + 7919 },
  { name: 'undeviced', write: () => undefined, read: same },
];
