// The Windows process APIs and Unix sockets cannot run on the same host.
// Require identical instrumentation before crediting a hit from either OS.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

function sources(report, host, absolute) {
  const files = new Map()
  for (const [path, file] of Object.entries(report)) {
    assert.equal(file.path, path)
    assert.match(path, absolute, `Unexpected ${host} source path ${path}`)
    const name = path.replaceAll('\\', '/').split('/packages/smithers/flows/platform-node/src/')[1]
    assert.ok(name && !files.has(name), `Unexpected or duplicate source ${path}`)
    files.set(name, file)
  }
  return files
}

export function checkNativeCoverage(windows, macos, required) {
  const left = sources(windows, 'Windows', /^[A-Za-z]:[\\/]/)
  const right = sources(macos, 'macOS', /^\//)
  assert.ok(required.length > 0, 'Missing source inventory')
  for (const name of required) assert.ok(left.has(name), `Missing coverage for ${name}`)
  assert.deepEqual(new Set(left.keys()), new Set(right.keys()), 'Different native source inventories')
  const executed = [false, false]
  const missed = []
  const totals = { statements: 0, functions: 0, branches: 0 }
  for (const [name, a] of left) {
    const b = right.get(name)
    for (const [metric, map, hits] of [
      ['statements', 'statementMap', 's'],
      ['functions', 'fnMap', 'f'],
      ['branches', 'branchMap', 'b']
    ]) {
      assert.deepEqual(a[map], b[map], `Different ${metric} in ${name}`)
      for (const file of [a, b]) {
        assert.deepEqual(Object.keys(file[hits]), Object.keys(file[map]), `Unexpected ${metric} counters in ${name}`)
      }
      for (const [id, entry] of Object.entries(a[map])) {
        const locations = hits === 'b' ? entry.locations : [entry.loc ?? entry]
        const counts = [a, b].map(file => hits === 'b' ? file[hits][id] : [file[hits][id]])
        for (const values of counts) {
          assert.equal(values.length, locations.length, `Missing ${metric} in ${name}`)
          assert.ok(values.every(n => Number.isSafeInteger(n) && n >= 0), `Invalid ${metric} in ${name}`)
        }
        if (hits === 's') counts.forEach(([n], i) => { executed[i] ||= n > 0 })
        for (const [index, location] of locations.entries()) {
          totals[metric]++
          if (!counts.some(values => values[index] > 0)) {
            missed.push(`${name}:${location.start?.line ?? entry.loc.start.line} ${metric} ${id}[${index}]`)
          }
        }
      }
    }
  }
  // Istanbul line coverage is derived from statement hits on each line.
  assert.ok(Object.values(totals).every(n => n > 0), 'Empty coverage report')
  assert.ok(executed.every(Boolean), 'Each native suite must execute statements')
  assert.equal(missed.length, 0, `Uncovered native code:\n${missed.join('\n')}`)
  return totals
}

if (import.meta.main) {
  const read = artifact => JSON.parse(readFileSync(join(process.argv[2], artifact, 'coverage-final.json'), 'utf8'))
  const required = readdirSync(new URL('../../smithers/flows/platform-node/src/', import.meta.url), { recursive: true })
    .filter(name => /\.(?:ts|vibe)$/.test(name)).map(name => name.replaceAll('\\', '/'))
  console.log('100% native coverage', checkNativeCoverage(read('node-host-coverage'), read('macos-host-coverage'), required))
}
