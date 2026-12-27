const { pathname, search, hash } = window.location
const query = new URLSearchParams(search)
const legacyThread = /^\/t\/([\w-]{1,160})\/?$/.exec(pathname)?.[1]

if (legacyThread || pathname === '/full.html') {
  const canonicalQuery = query.toString()
  const canonicalHash = legacyThread ? '#/thread/' + legacyThread : hash
  window.history.replaceState(window.history.state, '', '/' + (canonicalQuery ? '?' + canonicalQuery : '') + canonicalHash)
}
