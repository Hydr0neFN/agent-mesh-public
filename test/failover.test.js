// mesh failover: the plan moves the pages hostname and the phone (remote) hostname together, the Cloudflare
// ingress merge only touches those two, and the execution refuses anything else.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { planFailover, planRollback, mergeIngress, executeAction, executePlan, siteConfig, movedHosts, PAGES_HOST, REMOTE_HOST, REMOTE_SERVICE, PAGES_SERVICE } from '../lib/failover.js'

const SITES = { primary: { host: 'hub-1', tunnel: 'TUN1' }, standby: { host: 'hub-2', tunnel: 'TUN2' } }

test('plan: both hostnames get add-ingress and point-dns on the new site and remove-ingress on the old one; the hub unit order is unchanged', () => {
  for (const [to, from] of [['standby', 'primary'], ['primary', 'standby']]) {
    const plan = planFailover(to, SITES)
    const cf = plan.filter(a => a.kind === 'cloudflare')
    for (const [hostname, service] of [[PAGES_HOST, PAGES_SERVICE], [REMOTE_HOST, REMOTE_SERVICE]]) {
      assert.deepEqual(cf.filter(a => a.hostname === hostname).map(a => [a.action, a.role]), [['add-ingress', to], ['point-dns', to], ['remove-ingress', from]], hostname)
      assert.equal(cf.find(a => a.hostname === hostname && a.action === 'add-ingress').service, service)
      assert.equal(cf.find(a => a.hostname === hostname && a.action === 'point-dns').target, `${SITES[to].tunnel}.cfargotunnel.com`)
    }
    assert.equal(REMOTE_SERVICE, 'http://127.0.0.1:7712', 'the hub\'s loopback listener for the phone')
    // the new hub is started (and has pulled the replica) before any hostname points at it; the old tunnel lets go last
    const idx = f => plan.findIndex(f)
    assert.ok(idx(a => a.kind === 'systemctl' && a.role === to && a.action === 'start' && a.unit === 'agent-mesh.service') < idx(a => a.kind === 'cloudflare' && a.action === 'add-ingress'))
    assert.ok(idx(a => a.kind === 'sync') < idx(a => a.kind === 'systemctl' && a.role === to && a.action === 'start'))
    assert.ok(idx(a => a.action === 'point-dns') < idx(a => a.action === 'remove-ingress'))
    assert.ok(plan.every(a => a.kind !== 'cloudflare' || [PAGES_HOST, REMOTE_HOST].includes(a.hostname)))
  }
})

test('plan: MESH_REMOTE_HOST sets another phone hostname, empty switches it off; siteConfig carries it', () => {
  assert.equal(siteConfig({}).remote_host, REMOTE_HOST)
  assert.equal(siteConfig({ MESH_REMOTE_HOST: 'phone.example.org' }).remote_host, 'phone.example.org')
  assert.equal(siteConfig({ MESH_REMOTE_HOST: '' }).remote_host, '')
  const custom = planFailover('standby', { ...SITES, remote_host: 'phone.example.org' })
  assert.ok(custom.some(a => a.hostname === 'phone.example.org' && a.action === 'add-ingress'))
  assert.ok(!custom.some(a => a.hostname === REMOTE_HOST))
  const off = planFailover('standby', { ...SITES, remote_host: '' })
  assert.deepEqual([...new Set(off.filter(a => a.kind === 'cloudflare').map(a => a.hostname))], [PAGES_HOST])
  assert.deepEqual(movedHosts(SITES).map(h => h.hostname), [PAGES_HOST, REMOTE_HOST])
  assert.throws(() => planFailover('moon', SITES))
})

test('rollback: ingress and DNS of both hostnames are removed on both tunnels', () => {
  const plan = planRollback(SITES)
  const cf = plan.filter(a => a.kind === 'cloudflare')
  for (const hostname of [PAGES_HOST, REMOTE_HOST]) {
    assert.deepEqual(cf.filter(a => a.hostname === hostname && a.action === 'remove-ingress').map(a => a.role).sort(), ['primary', 'standby'])
    assert.equal(cf.filter(a => a.hostname === hostname && a.action === 'delete-dns').length, 1)
  }
})

test('ingress merge: the remote rule is added before the catch-all, replaced in place, removed; every other rule stays byte-identical and in order', () => {
  const other = [{ hostname: 'shop.example.org', service: 'http://localhost:8000' }, { hostname: PAGES_HOST, service: PAGES_SERVICE }, { hostname: 'blog.example.org', service: 'http://localhost:9000', originRequest: { noTLSVerify: true } }]
  const catchAll = { service: 'http_status:404' }
  const base = [...other, catchAll]
  const added = mergeIngress(base, 'add', { hostname: REMOTE_HOST, service: REMOTE_SERVICE })
  assert.deepEqual(added, [...other, { hostname: REMOTE_HOST, service: REMOTE_SERVICE }, catchAll])
  assert.equal(JSON.stringify(added.filter(r => r.hostname !== REMOTE_HOST)), JSON.stringify(base), 'nothing else changed')
  assert.deepEqual(mergeIngress(added, 'add', { hostname: REMOTE_HOST, service: REMOTE_SERVICE }), added, 'idempotent')
  assert.equal(mergeIngress(added, 'add', { hostname: REMOTE_HOST, service: 'http://127.0.0.1:9999' }).find(r => r.hostname === REMOTE_HOST).service, 'http://127.0.0.1:9999')
  assert.deepEqual(mergeIngress(added, 'remove', { hostname: REMOTE_HOST }), base)
})

// fake `cf` / `ssh`: records the calls, serves a tunnel config and DNS records
function fakeRunner(config) {
  const calls = []
  const run = (cmd, args) => {
    calls.push([cmd, ...args])
    if (cmd === 'cf' && args[0] === 'tunnels' && args[1] === 'config' && args[2] === 'get') return { code: 0, stdout: JSON.stringify({ result: { config } }), stderr: '' }
    if (cmd === 'cf' && args[0] === 'dns' && args[2] === 'list') return { code: 0, stdout: JSON.stringify({ result: [{ id: 'rec1', name: args[args.indexOf('--name') + 1], type: 'CNAME' }] }), stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  }
  return { run, calls }
}

test('execution: the remote hostname goes through the same GET-merge-PUT, DNS is edited for it, other hostnames are refused', () => {
  const config = { ingress: [{ hostname: 'shop.example.org', service: 'http://localhost:8000' }, { service: 'http_status:404' }] }
  const f = fakeRunner(config)
  executeAction({ kind: 'cloudflare', role: 'standby', action: 'add-ingress', tunnel: 'TUN2', hostname: REMOTE_HOST, service: REMOTE_SERVICE }, f.run)
  const put = f.calls.find(c => c[1] === 'tunnels' && c[3] === 'update')
  const body = JSON.parse(put[put.indexOf('--body') + 1])
  assert.deepEqual(body.config.ingress, [config.ingress[0], { hostname: REMOTE_HOST, service: REMOTE_SERVICE }, config.ingress[1]])
  executeAction({ kind: 'cloudflare', role: 'standby', action: 'point-dns', zone: 'example.net', hostname: REMOTE_HOST, target: 'TUN2.cfargotunnel.com', proxied: true }, f.run)
  const edit = f.calls.find(c => c[1] === 'dns' && c[2] === 'records' && c[3] === 'edit')
  assert.deepEqual(JSON.parse(edit[edit.indexOf('--body') + 1]), { type: 'CNAME', name: REMOTE_HOST, content: 'TUN2.cfargotunnel.com', proxied: true, ttl: 1 })
  for (const hostname of ['www.example.org', 'shop.example.org']) {
    assert.throws(() => executeAction({ kind: 'cloudflare', role: 'standby', action: 'add-ingress', tunnel: 'TUN2', hostname, service: 'http://x' }, f.run), /refusing to touch/)
  }
  // a whole plan: six Cloudflare actions (two hostnames x add, dns, remove), all of them ok
  const g = fakeRunner({ ingress: [{ service: 'http_status:404' }] })
  const log = []
  executePlan(planFailover('standby', SITES), { run: g.run, log: a => log.push(a) })
  assert.equal(log.filter(a => a.kind === 'cloudflare' && a.result === 'ok').length, 6)
})

test('replica unit: pulls the whole state dir (so remote.json, vapid.json, push-subs.json, audit and blobs travel), keeps modes, never runs next to a live hub', () => {
  const unit = fs.readFileSync(new URL('../deploy/agent-mesh-replica.service', import.meta.url), 'utf8')
  assert.match(unit, /rsync -a --delete/, 'archive mode keeps permissions')
  assert.match(unit, /root@\$\{REPLICA_SOURCE\}:\.\/ \/var\/lib\/private\/agent-mesh\//, 'the whole state dir, not a list of files')
  assert.doesNotMatch(unit, /--exclude=(?!\*\.tmp)/, 'nothing but atomic-write leftovers is excluded')
  assert.doesNotMatch(unit, /--no-perms|--chmod/, 'modes are not rewritten')
  assert.match(unit, /ExecCondition=\/bin\/sh -c '! systemctl is-active --quiet agent-mesh\.service'/)
  assert.match(unit, /remote\.json[\s\S]*vapid\.json[\s\S]*push-subs\.json/, 'the unit documents what the phone ingress needs')
})

test('the live drill checks the remote hostname and the secrets\' modes', () => {
  const drill = fs.readFileSync(new URL('./live/s3-failover-drill.sh', import.meta.url), 'utf8')
  const lib = fs.readFileSync(new URL('./live/lib.sh', import.meta.url), 'utf8')
  assert.match(lib, /REMOTE_HOST=\$\{REMOTE_HOST:-remote\.example\.net\}/)
  assert.match(lib, /remote_rules\(\)/)
  assert.match(lib, /other_rules\(\).*REMOTE_HOST/)
  for (const needle of ['remote_rules', 'remote_ok', 'secret_modes', '/chat/login', 'remote.json']) assert.ok(drill.includes(needle), needle)
})
