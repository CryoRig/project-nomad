import assert from 'node:assert/strict'
import { test } from 'node:test'

import { sha512Crypt } from '../../app/utils/sha512_crypt.js'
import {
  allocateHostname,
  imageArchiveName,
  isSafeRelativePath,
  normalizeMac,
  normalizeReplicationSettings,
  parseRangeHeader,
  rewriteComposeForReplica,
  targetNeedsOsInstall,
} from '../../app/utils/replication.js'
import {
  injectScriptVars,
  renderGrubConfig,
  renderTargetEnv,
  renderUserData,
  sourceUrlFromHost,
} from '../../app/utils/replication_templates.js'

test('sha512Crypt matches the glibc reference vectors', () => {
  assert.equal(
    sha512Crypt('Hello world!', 'saltstring'),
    '$6$saltstring$svn8UoSVapNtMuq1ukKS4tPQd8iKwSMHWjl/O817G3uBnIFNjnQJuesI68u4OTLiBFdcbYEdFCoEOfaS35inz1'
  )
  assert.equal(
    sha512Crypt('Hello world!', 'saltstringsaltstring', 10000),
    '$6$rounds=10000$saltstringsaltst$OW1/O6BYHV6BcXZu8QVeXbDWra3Oeqh0sbHbbMCVNSnCM/UrjmM0Dp8vOuZeHBy/YTBmSK6H9qs/y3RnOaw5v.'
  )
  // Rounds below the minimum are clamped to 1000 and spelled out.
  assert.equal(
    sha512Crypt('we have a short salt string but not a short password', 'roundstoolow', 10),
    '$6$rounds=1000$roundstoolow$yjTuW7RnC.d35QcVTFIb6uvh/7IQ1.GFtFN3i/.jwmeWEhzjf4uD/OPCb4jRl6atJGYhLst8IyR6YAtTrriMU1'
  )
})

test('allocateHostname picks unused nomad-100..999 names and stays in range once all are used', () => {
  const used = new Set<string>()
  for (let i = 0; i < 900; i++) {
    const name = allocateHostname(used)
    assert.match(name, /^nomad-[1-9]\d{2}$/)
    assert.ok(!used.has(name))
    used.add(name)
  }
  for (let i = 0; i < 50; i++) {
    assert.match(allocateHostname(used), /^nomad-[1-9]\d{2}$/)
  }
})

test('allocateHostname picks randomly rather than sequentially', () => {
  assert.equal(
    allocateHostname([], () => 387),
    'nomad-487'
  )
  assert.equal(
    allocateHostname(['nomad-100'], () => 0),
    'nomad-101'
  )
})

test('normalizeMac accepts common spellings only', () => {
  assert.equal(normalizeMac('AA-BB-CC-dd-ee-ff'), 'aa:bb:cc:dd:ee:ff')
  assert.equal(normalizeMac('aabbccddeeff'), 'aa:bb:cc:dd:ee:ff')
  assert.equal(normalizeMac('unknown'), null)
  assert.equal(normalizeMac('aa:bb:cc:dd:ee'), null)
})

test('normalizeReplicationSettings fills defaults and drops invalid values', () => {
  const s = normalizeReplicationSettings(
    {
      interface: 'eth0; rm -rf /',
      username: 'Root!',
      password: 'x',
      finishAction: 'explode',
      categories: ['maps', 'nope'],
      maxParallel: 99,
    },
    'fallback1'
  )
  assert.equal(s.interface, 'auto')
  assert.equal(s.username, 'nomad')
  assert.equal(s.password, 'fallback1')
  assert.equal(s.finishAction, 'poweroff')
  assert.deepEqual(s.categories, ['maps'])
  assert.equal(s.maxParallel, 3)
  assert.equal(s.countdown, true)

  const all = normalizeReplicationSettings(undefined)
  assert.equal(all.categories.length, 10)
  assert.ok(all.password.length >= 8)
})

test('parseRangeHeader handles open, closed, suffix and bad ranges', () => {
  assert.equal(parseRangeHeader(undefined, 100), null)
  assert.deepEqual(parseRangeHeader('bytes=10-', 100), { start: 10, end: 99 })
  assert.deepEqual(parseRangeHeader('bytes=10-19', 100), { start: 10, end: 19 })
  assert.deepEqual(parseRangeHeader('bytes=90-500', 100), { start: 90, end: 99 })
  assert.deepEqual(parseRangeHeader('bytes=-10', 100), { start: 90, end: 99 })
  assert.equal(parseRangeHeader('bytes=100-', 100), 'unsatisfiable')
  assert.equal(parseRangeHeader('bytes=5-1', 100), 'unsatisfiable')
  assert.equal(parseRangeHeader('bytes=0-1,5-6', 100), null)
})

test('isSafeRelativePath refuses anything that could leave the storage root', () => {
  assert.ok(isSafeRelativePath('zim/wikipedia_en.zim'))
  for (const bad of ['', '/etc/passwd', '../x', 'zim/../../x', 'zim//x', 'zim\\x', 'zim/./x']) {
    assert.ok(!isSafeRelativePath(bad), bad)
  }
})

test('imageArchiveName is a flat, shell-safe file name', () => {
  assert.equal(
    imageArchiveName('ghcr.io/crosstalk-solutions/project-nomad:1.2.3'),
    'ghcr.io_crosstalk-solutions_project-nomad_1.2.3.tar'
  )
})

test('targetNeedsOsInstall only allows (re)installing before the OS is done', () => {
  assert.ok(targetNeedsOsInstall(undefined))
  assert.ok(targetNeedsOsInstall('error'))
  assert.ok(!targetNeedsOsInstall('installing-nomad'))
  assert.ok(!targetNeedsOsInstall('done'))
})

test('rewriteComposeForReplica pins images, stops pulls and drops services it cannot provide', () => {
  const template = [
    'name: project-nomad',
    'services:',
    '  admin:',
    '    image: ghcr.io/crosstalk-solutions/project-nomad:latest',
    '    pull_policy: always',
    '    environment:',
    '      - APP_KEY=replaceme',
    '  dozzle:',
    '    # removed on the source',
    '    image: amir20/dozzle:v10.0',
    '  mysql:',
    '    image: mysql:8.0',
    'volumes:',
    '  image:',
    '    image: not-a-service',
  ].join('\n')
  const out = rewriteComposeForReplica(template, {
    admin: 'ghcr.io/crosstalk-solutions/project-nomad:1.2.3',
    mysql: 'mysql:8.0',
    image: 'should-not-apply',
  })
  assert.match(out, /^ {4}image: ghcr\.io\/crosstalk-solutions\/project-nomad:1\.2\.3$/m)
  assert.match(out, /^ {4}pull_policy: missing$/m)
  assert.match(out, /^ {4}image: mysql:8\.0$/m)
  assert.match(out, /APP_KEY=replaceme/)
  assert.match(out, /^ {4}image: not-a-service$/m)
  assert.doesNotMatch(out, /dozzle/)
})

test('renderGrubConfig points the installer at the source through the DHCP server address', () => {
  const cfg = renderGrubConfig({ token: 'tok', countdownSeconds: 10 })
  assert.match(cfg, /set timeout=10/)
  assert.match(
    cfg,
    /url=http:\/\/\$\{net_default_server\}:8080\/api\/replication\/peer\/tok\/kit\/ubuntu\.iso/
  )
  assert.match(
    cfg,
    /"ds=nocloud-net;s=http:\/\/\$\{net_default_server\}:8080\/api\/replication\/peer\/tok\/autoinstall\/\$\{nomad_mac\}\/"/
  )
})

test('renderUserData is unattended and offline', () => {
  const yaml = renderUserData({
    baseUrl: 'http://10.77.0.1:8080/api/replication/peer/tok',
    hostname: 'nomad-123',
    username: 'nomad',
    passwordHash: '$6$salt$hash',
  })
  assert.match(yaml, /^#cloud-config\nautoinstall:\n {2}version: 1\n/)
  assert.match(yaml, /interactive-sections: \[\]/)
  assert.match(yaml, /fallback: offline-install/)
  assert.match(yaml, /hostname: "nomad-123"/)
  assert.match(yaml, /password: "\$6\$salt\$hash"/)
  assert.match(yaml, /scripts\/early\.sh/)
  assert.match(yaml, /scripts\/late\.sh/)
})

test('renderTargetEnv and injectScriptVars quote values for the shell', () => {
  const env = renderTargetEnv({
    sourceUrl: 'http://10.77.0.1:8080',
    token: "a'b",
    mac: 'aa:bb:cc:dd:ee:ff',
    hostname: 'nomad-123',
    finishAction: 'poweroff',
  })
  assert.match(env, /^NOMAD_TOKEN='a'\\''b'$/m)
  assert.equal(
    injectScriptVars('#!/bin/sh\n# @@NOMAD_VARS@@\necho', 'http://x/y'),
    "#!/bin/sh\nNOMAD_BASE='http://x/y'\necho"
  )
})

test('sourceUrlFromHost only accepts IPv4 hosts', () => {
  assert.equal(sourceUrlFromHost('10.77.0.1:8080'), 'http://10.77.0.1:8080')
  assert.equal(sourceUrlFromHost('10.77.0.1'), 'http://10.77.0.1')
  assert.equal(sourceUrlFromHost('evil.example:8080'), null)
  assert.equal(sourceUrlFromHost('10.77.0.1:8080$(reboot)'), null)
  assert.equal(sourceUrlFromHost('300.1.1.1'), null)
})
