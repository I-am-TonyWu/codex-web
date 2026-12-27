import { defineConfig } from 'tsup'

export default defineConfig({
  entry: { index: 'src/cli/index.ts', workspaceIndexWorker: 'src/server/workspaceIndexWorker.ts' },
  outDir: 'dist-cli',
  format: 'esm',
  target: 'node24',
  removeNodeProtocol: false,
  sourcemap: true,
  clean: true,
  banner: {
    js: '#!/usr/bin/env node',
  },
  external: ['express', 'commander'],
})
