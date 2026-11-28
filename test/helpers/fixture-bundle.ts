import { resolve } from 'node:path';
import { build, buildSync, type BuildOptions, type OutputFile } from 'esbuild';
import { sourcePlugins } from '../../ui/source-plugins';

export type FixtureBundle = { js: string; css: string; files: OutputFile[] };

/**
 * Bundles one browser fixture entry with the UI build's source plugins, in memory.
 * `js` and `css` are the entry's own outputs; `files` also holds the assets it emits.
 */
export async function bundleFixture(options: BuildOptions): Promise<FixtureBundle> {
  const result = await build({
    bundle: true, format: 'iife', platform: 'browser', target: 'es2020', jsx: 'automatic', logLevel: 'silent',
    ...(options.outfile ? {} : { outdir: '/fixture' }),
    ...options,
    write: false, metafile: true,
    plugins: [...sourcePlugins, ...(options.plugins ?? [])],
  });
  const entries = Object.entries(result.metafile.outputs).filter(([, output]) => output.entryPoint);
  if (entries.length !== 1) throw new Error(`A fixture bundle has one entry point, not ${entries.length}`);
  const [entryPath, entry] = entries[0]!;
  const text = (path: string | undefined) => path === undefined ? '' : result.outputFiles.find(file => file.path === resolve(path))!.text;
  return { js: text(entryPath), css: text(entry.cssBundle), files: result.outputFiles };
}

/** The app stylesheet, with its font files left out and its remote imports dropped. */
export function bundleAppStyles(): string {
  return buildSync({
    entryPoints: [resolve('ui/src/style.css')], bundle: true, write: false,
    loader: { '.woff': 'empty', '.woff2': 'empty', '.ttf': 'empty' },
  }).outputFiles[0]!.text.replace(/@import[^;]+;/g, '');
}
