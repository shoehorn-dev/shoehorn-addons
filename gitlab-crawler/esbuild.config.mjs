import { build, context } from 'esbuild';

const watch = process.argv.includes('--watch');

// Shoehorn runs the bundle as one script in a QuickJS sandbox and calls the functions it finds on
// the global object. The iife format and the footer put what src/index.ts exports there.
const options = {
  entryPoints: ['src/index.ts'],
  bundle: true,
  outfile: 'dist/addon.js',
  format: 'iife',
  globalName: '__addon__',
  footer: { js: 'if(typeof __addon__!=="undefined"){for(var k in __addon__)globalThis[k]=__addon__[k];}' },
  target: 'es2020',
  platform: 'neutral',
  minify: !watch,
  logLevel: 'info',
};

if (watch) {
  // Rebuilds dist/addon.js on every change, until you stop it with Ctrl+C. A build that fails
  // removes the bundle, so you can't publish the one from before the mistake.
  // Not named ctx: in an addon's own code that is Shoehorn's API.
  const watcher = await context(options);
  await watcher.watch();
} else {
  await build(options);
}
