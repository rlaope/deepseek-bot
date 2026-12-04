// Builds the app into dist/: the main process and the preload as CommonJS for Electron, the window's two
// scripts for the browser. The socket protocol and the connection are the terminal's own sources (../tui).
import { build } from 'esbuild'
import { cpSync, mkdirSync, rmSync } from 'node:fs'

rmSync('dist', { recursive: true, force: true })
mkdirSync('dist/renderer', { recursive: true })

const common = { bundle: true, logLevel: 'warning', sourcemap: false, target: 'es2022' }
await build({ ...common, entryPoints: ['src/main.ts'], platform: 'node', format: 'cjs', external: ['electron'], outfile: 'dist/main.cjs' })
await build({ ...common, entryPoints: ['src/preload.ts'], platform: 'node', format: 'cjs', external: ['electron'], outfile: 'dist/preload.cjs' })
await build({ ...common, entryPoints: ['src/renderer/app.ts'], platform: 'browser', format: 'iife', outfile: 'dist/renderer/renderer.js' })
await build({ ...common, entryPoints: ['src/renderer/companion-entry.ts'], platform: 'browser', format: 'iife', minify: true, outfile: 'dist/renderer/companion.js' })
cpSync('src/renderer/index.html', 'dist/renderer/index.html')
cpSync('src/renderer/style.css', 'dist/renderer/style.css')
// Her face, for the conversation's avatar (a crop of art/base.png).
cpSync('src/renderer/face.webp', 'dist/renderer/face.webp')
// Her layers, made from the art by art/prepare.py.
cpSync('src/renderer/avatar', 'dist/renderer/avatar', { recursive: true, filter: (path) => !path.endsWith('.json') })
