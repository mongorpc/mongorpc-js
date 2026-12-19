import { defineConfig } from 'tsup';

export default defineConfig({
    entry: ['src/index.ts'],
    format: ['cjs', 'esm'],
    dts: true,
    splitting: false,
    sourcemap: true,
    clean: true,
    minify: false,
    treeshake: true,
    // es2022 runs in modern browsers, Node 18+, Deno, Bun and edge runtimes.
    target: 'es2022',
    platform: 'neutral',
    outDir: 'dist',
});
