import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const read = (rel) => readFile(new URL(rel, import.meta.url), 'utf8')

test('register page stacks configuration and runtime modules vertically without two-column splitting', async () => {
  const [registerView, taskSettings] = await Promise.all([
    read('../src/views/Register.vue'),
    read('../src/views/register/RegisterTaskSettingsPanel.vue'),
  ])

  assert.doesNotMatch(registerView, /grid-template-columns:\s*repeat\(2/)
  assert.match(registerView, /\.register-layout\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/s)

  const configColumnBlock = registerView.match(/\.register-config-column\s*\{[^}]*\}/g)
  assert.equal(configColumnBlock?.length, 1, 'expected a single consolidated .register-config-column rule')
  assert.match(configColumnBlock[0], /display:\s*grid;/)
  assert.match(configColumnBlock[0], /align-content:\s*start;/)

  const taskSettingsBlock = taskSettings.match(/\.register-task-settings\s*\{[^}]*\}/)
  assert.ok(taskSettingsBlock, 'missing .register-task-settings rule')
  assert.match(taskSettingsBlock[0], /display:\s*grid;/)
  assert.match(taskSettingsBlock[0], /align-content:\s*start;/)
})
