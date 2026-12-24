// Prints the mesh install state of THIS machine's real Claude Code config (read-only).
const fs = require('fs'), os = require('os'), p = require('path')
const rd = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return {} } }
const cj = rd(p.join(os.homedir(), '.claude.json'))
const st = rd(p.join(os.homedir(), '.claude', 'settings.json'))
const mesh = cj.mcpServers && cj.mcpServers.mesh
console.log(JSON.stringify({
  mesh: !!mesh && (mesh.args || []).some(a => /mesh-mcp\.js$/.test(a)),
  inbound: st.crossSessionInbound || null,
  hooks_mention_mesh: JSON.stringify(st.hooks || {}).includes('mesh'),
  account: (cj.oauthAccount && cj.oauthAccount.emailAddress) || null,
}))
