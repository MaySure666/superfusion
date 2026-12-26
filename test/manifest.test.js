import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
const kit = join(dshHome, 'skills', 'dsh-go-plugin', 'kit', 'lib', 'testing.js')

test('manifest declares the three native surfaces', async () => {
  assert.ok(existsSync(join(root, 'package.json')), 'package.json exists')
  const { createTestHost } = await import(pathToFileURL(kit).href)
  const plugin = await import(pathToFileURL(join(root, 'lib', 'index.js')).href)
  const host = createTestHost({ dir: root })
  plugin.apply(host.ctx)

  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const row = host.contributions()
  assert.equal(row.state, 'ok')
  assert.equal(row.title, '超融')
  assert.equal(row.icon, 'robot')
  assert.equal(pkg.dshGo.minApp, '2.3.3')
  assert.deepEqual(row.wants, ['draft'])
  assert.equal(row.contributes['composer.actions'].length, 1)
  assert.equal(row.contributes['composer.actions'][0].id, 'delegate')
  assert.equal(row.contributes.panels.length, 1)
  assert.equal(row.contributes.panels[0].id, 'superfusion')
  assert.deepEqual(row.contributes.panels[0].placement, ['chat.panel', 'features'])
  assert.equal(row.contributes['settings.items'].length, 1)
  assert.equal(row.contributes['settings.items'][0].id, 'open-panel')
  assert.equal(row.contributes['settings.items'][0].kind, 'panel')
  assert.equal(row.contributes['settings.items'][0].panel, 'superfusion')
})
