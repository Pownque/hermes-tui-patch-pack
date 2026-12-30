import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { receiptSessionIdentity, sameHomePath } from '../app/submissionDestination.js'

// A receipt's target_profile_home carries the gateway's raw profile_id; on Windows that can be a
// junction path (e.g. C:\Users\...\AppData\Local\hermes) while this client realpaths HERMES_HOME
// (the real directory). sameHomePath must see through the second spelling. Junctions need no admin
// rights on Windows; POSIX symlinks are the equivalent second spelling of one real directory.
describe('sameHomePath', () => {
  let real: string
  let link: string

  beforeEach(() => {
    real = realpathSync(mkdtempSync(join(tmpdir(), 'ink-same-home-real-')))
    link = join(tmpdir(), `ink-same-home-link-${randomUUID()}`)
    symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir')
  })

  afterEach(() => {
    rmSync(link, { force: true }) // removes the junction itself, never its target
    rmSync(real, { recursive: true, force: true })
  })

  it('matches a home against itself', () => {
    expect(sameHomePath(real, real)).toBe(true)
  })

  it('matches a junction spelling against the real path it resolves to, in either order', () => {
    expect(sameHomePath(link, real)).toBe(true)
    expect(sameHomePath(real, link)).toBe(true)
  })

  it('never matches when either side is missing or empty', () => {
    expect(sameHomePath(undefined, real)).toBe(false)
    expect(sameHomePath(null, real)).toBe(false)
    expect(sameHomePath('', real)).toBe(false)
    expect(sameHomePath(real, undefined)).toBe(false)
    expect(sameHomePath(real, null)).toBe(false)
    expect(sameHomePath(real, '')).toBe(false)
    expect(sameHomePath(undefined, undefined)).toBe(false)
  })

  it('does not match two different homes', () => {
    const other = realpathSync(mkdtempSync(join(tmpdir(), 'ink-same-home-other-')))
    try {
      expect(sameHomePath(real, other)).toBe(false)
      expect(sameHomePath(link, other)).toBe(false)
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })

  it('falls back to resolved strings for a home that does not exist yet', () => {
    // A not-yet-created profile: canonicalHome resolves the existing ancestors and keeps the
    // missing tail, so identical spellings still compare equal and different ones do not.
    const missing = join(real, 'profiles', 'newcomer')
    expect(sameHomePath(missing, missing)).toBe(true)
    expect(sameHomePath(missing, join(real, 'profiles', 'other'))).toBe(false)
  })
})

// Windows path semantics are case-insensitive, but realpathSync can hand back the two spellings
// of one directory with different letter cases — a junction (e.g. C:\Users\...\AppData\Local\hermes)
// can realpath to a lowercase spelling while the native path stayed uppercase — so the receipt's
// home check must not fail on letter case.
function junctionsSupported(): boolean {
  try {
    const real = mkdtempSync(join(tmpdir(), 'ink-junction-probe-'))
    const link = join(tmpdir(), `ink-junction-probe-${randomUUID()}`)
    symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir')
    rmSync(link, { force: true })
    rmSync(real, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

const junctionsAvailable = junctionsSupported()

describe('sameHomePath case variants', () => {
  it('matches two case spellings of one home without any junction (portable)', () => {
    expect(sameHomePath('D:\\AI\\hermes', 'd:\\ai\\hermes')).toBe(true)
    expect(sameHomePath('d:\\ai\\hermes', 'D:\\AI\\hermes')).toBe(true)
  })

  it.skipIf(!junctionsAvailable)('matches a real junction against its target under a case variant', () => {
    const real = realpathSync(mkdtempSync(join(tmpdir(), 'ink-same-home-case-')))
    const link = join(tmpdir(), `ink-same-home-case-${randomUUID()}`)
    symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      const resolved = realpathSync(link)
      const upper = resolved.toUpperCase()
      expect(sameHomePath(link, upper)).toBe(true)
      expect(sameHomePath(upper, link)).toBe(true)
    } finally {
      rmSync(link, { force: true }) // removes the junction itself, never its target
      rmSync(real, { recursive: true, force: true })
    }
  })
})

describe('receiptSessionIdentity', () => {
  it('uses the bare stored id when the hydration carried one', () => {
    expect(receiptSessionIdentity({ sid: 'runtime-1', storedSid: 'local-abc', profile: 'default', profileHome: '/h' })).toBe('local-abc')
  })

  it('falls back to the attached session id when the stored id is session_key-shaped', () => {
    // The agent-less hydrate leaves the routing key in the stored id; a receipt's bare
    // target_session_id can never equal it, so the attached sid is the comparison identity.
    expect(receiptSessionIdentity({ sid: 'local-abc', storedSid: 'agent:main:local:dm:local-abc', profile: 'default', profileHome: '/h' })).toBe('local-abc')
  })

  it('falls back to the attached session id when the stored id is missing', () => {
    expect(receiptSessionIdentity({ sid: 'local-abc', storedSid: null, profile: 'default', profileHome: '/h' })).toBe('local-abc')
  })

  it('returns null when neither side can serve as the identity', () => {
    expect(receiptSessionIdentity({ sid: 'agent:main:local:dm:local-abc', storedSid: 'agent:main:local:dm:local-abc', profile: 'default', profileHome: '/h' })).toBeNull()
    expect(receiptSessionIdentity({ sid: null, storedSid: null, profile: 'default', profileHome: '/h' })).toBeNull()
  })
})