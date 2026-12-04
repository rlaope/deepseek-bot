/** What the window is allowed: writing plain text to the clipboard, from its own page, and nothing else. */
import assert from 'node:assert/strict'
import { allowed } from '../src/permission.ts'

const page = 'file:///app/dist/renderer/index.html'
const own = { permission: 'clipboard-sanitized-write', ownWindow: true, requestingUrl: page, pageUrl: page }

assert.equal(allowed(own), true, "the window's own page may write to the clipboard")
assert.equal(allowed({ ...own, requestingUrl: 'https://example.com/' }), false, 'another URL')
assert.equal(allowed({ ...own, requestingUrl: `${page}#x` }), false, 'the same file with a different URL')
assert.equal(allowed({ ...own, requestingUrl: 'file://' }), false, 'an origin, not the page')
assert.equal(allowed({ ...own, requestingUrl: undefined }), false, 'no URL at all')
assert.equal(allowed({ ...own, ownWindow: false }), false, 'another webContents, or none')
for (const permission of ['clipboard-read', 'notifications', 'media', 'geolocation', 'openExternal', 'unknown']) {
  assert.equal(allowed({ ...own, permission }), false, permission)
}

process.stdout.write('permission: ok\n')
