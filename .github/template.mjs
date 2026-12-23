// Run from the repository root. Only committed template files are distributable.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'

const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
const git = (...args) => run('git', ['-c', 'core.autocrlf=false', ...args])
const sha = (bytes, algorithm = 'sha256', encoding = 'hex') => createHash(algorithm).update(bytes).digest(encoding)
const commit = git('rev-parse', 'HEAD').toString().trim()
const { name, private: isPrivate } = JSON.parse(git('show', commit + ':package.json'))
assert.ok(isPrivate && ['main-app', 'micro-app'].includes(name))
const pkg = 'gz-cli-template-' + name
const repository = 'gz-fronted/gg-cli-template-' + name
const registry = 'https://registry.npmjs.org/'
const [mode, destination, requested = '1.0.0'] = process.argv.slice(2)
const publish = mode === '--publish'
assert.ok(publish || (mode === '--pack' && destination), 'Use --pack <output-directory> [x.y.z] or --publish')
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const entries = git('ls-tree', '-rz', commit).toString().split('\0').filter(Boolean)
  .filter(line => !line.split('\t')[1].startsWith('.github/'))
const contentHash = sha(entries.join('\0'))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-template-'))
const npm = args => process.platform === 'win32'
  ? run('cmd.exe', ['/d', '/c', 'npm', ...args], tmp)
  : run('npm', args, tmp)

async function metadata() {
  const res = await fetch(registry + pkg, { signal: AbortSignal.timeout(20000) })
  if (res.status === 404) return null
  if (!res.ok) throw Error('npm HTTP ' + res.status)
  return res.json()
}

async function release() {
  let version = requested
  if (publish) {
    assert.equal(process.env.GITHUB_REPOSITORY, repository)
    assert.equal(process.env.GITHUB_REF, 'refs/heads/main')
    assert.equal(git('ls-remote', 'origin', 'refs/heads/main').toString().split('\t')[0], commit, 'Obsolete commit')
    const before = await metadata()
    if (!before) throw Error('Bootstrap the package before enabling automatic publishing')
    const latest = before['dist-tags'].latest
    assert.match(latest, stable)
    const current = before.versions[latest]
    assert.equal(current.repository?.url, 'git+https://github.com/' + repository + '.git')
    if (current.templateHash === contentHash) return console.log('Template unchanged:', latest)
    const [major, minor, patch] = latest.split('.')
    version = [major, minor, Number(patch) + 1].join('.')
  }
  assert.match(version, stable)
  const tar = git('archive', '--format=tar', commit, '--', '.', ':(exclude).github')
  const archive = gzipSync(tar, { level: 9 })
  const snapshot = { schemaVersion: 1, name, version, commit, repository: 'https://github.com/' + repository + '.git',
    sha256: sha(archive), files: entries.length }
  const manifest = { name: pkg, version, templateHash: contentHash, description: 'gz-cli-front ' + name + ' template',
    repository: { type: 'git', url: 'git+' + snapshot.repository }, files: ['snapshot.json', 'template.tar.gz'] }
  fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify(manifest, null, 2))
  fs.writeFileSync(path.join(tmp, 'snapshot.json'), JSON.stringify(snapshot, null, 2))
  fs.writeFileSync(path.join(tmp, 'template.tar.gz'), archive)
  const [packed] = JSON.parse(npm(['pack', '--json', '--ignore-scripts', '--offline']))
  assert.deepEqual(packed.files.map(f => f.path).sort(), ['package.json', 'snapshot.json', 'template.tar.gz'])
  const check = path.join(tmp, 'check')
  fs.mkdirSync(check)
  run('tar', ['-xf', packed.filename, '-C', check], tmp)
  const inner = path.join(check, 'package', 'template.tar.gz')
  assert.equal(sha(fs.readFileSync(inner)), snapshot.sha256)
  const project = path.join(tmp, 'project')
  fs.mkdirSync(project)
  for (const entry of entries) assert.match(entry, /^100(?:644|755) blob /, 'Unexpected link or submodule')
  // Git for Windows ships GNU tar. Windows bsdtar can misdecode UTF-8 filenames.
  const extractor = process.platform === 'win32'
    ? path.resolve(git('--exec-path').toString().trim(), '../../../usr/bin/tar.exe')
    : 'tar'
  fs.writeFileSync(path.join(tmp, 'template.tar'), tar)
  run(extractor, ['-xf', '../template.tar'], project)
  for (const entry of entries) {
    const [header, file] = entry.split('\t')
    const bytes = fs.readFileSync(path.join(project, file))
    assert.equal(sha(Buffer.concat([Buffer.from('blob ' + bytes.length + '\0'), bytes]), 'sha1'), header.split(' ')[2], file)
    if (/(^|\/)(\.env\.local|\.env\..+\.local|id_rsa|.+\.(pem|key|pfx))$/i.test(file)
      || /-----BEGIN (?:\w+ )?PRIVATE KEY-----|(?:npm_[a-zA-Z0-9]{36}|gh[pousr]_[a-zA-Z0-9]{36})/.test(bytes.toString())
      || (/(^|\/)(\.npmrc|\.env[^/]*)$/.test(file) && /(?:_auth(?:token)?|token|password|secret|username)\s*=\s*\S/i.test(bytes.toString()))) {
      throw Error('Check sensitive file: ' + file)
    }
  }
  console.log(pkg, version, snapshot)
  if (!publish) {
    fs.mkdirSync(destination, { recursive: true })
    fs.copyFileSync(path.join(tmp, packed.filename), path.join(destination, packed.filename))
    return
  }
  const integrity = 'sha512-' + sha(fs.readFileSync(path.join(tmp, packed.filename)), 'sha512', 'base64')
  npm(['publish', packed.filename, '--access=public', '--ignore-scripts', '--registry=' + registry])
  for (let attempt = 0; attempt < 61; attempt++) {
    const published = (await metadata())?.versions[version]
    if (published) {
      assert.equal(published.dist.integrity, integrity)
      return console.log('Verified', pkg, version)
    }
    console.log('Waiting for npm processing:', pkg, version, attempt + 1)
    await new Promise(resolve => setTimeout(resolve, 15000))
  }
  throw Error('Registry verification timed out. Verify the npm version and integrity before retrying.')
}
try {
  await release()
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
