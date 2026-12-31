import assert from 'node:assert/strict'
import test from 'node:test'
import {
  capabilityRequiresApproval,
  formatObjectRef,
  parseObjectRef,
  validateManifest,
} from '../src/contract.js'
import { SlimeError } from '../src/errors.js'
import { createBrowserPart } from '../src/parts/browser.js'
import { createNotesPart } from '../src/parts/notes.js'

function notesManifest() {
  return structuredClone(createNotesPart().manifest)
}

function expectValidationError(callback, pattern) {
  assert.throws(
    callback,
    (error) => (
      error instanceof SlimeError
      && error.code === 'validation_failed'
      && (!pattern || pattern.test(error.message))
    ),
  )
}

test('accepts the notes part manifest', () => {
  const manifest = notesManifest()
  assert.equal(validateManifest(manifest), manifest)
})

test('accepts the browser part manifest', () => {
  const manifest = createBrowserPart().manifest
  assert.equal(validateManifest(manifest), manifest)
  assert.equal(manifest.partId, 'browser')
  assert.equal(manifest.coverage, 'partial')
  assert.ok(manifest.capabilities.some((capability) => capability.id === 'browser.close_tab'))
})

test('rejects invalid protocol, duplicate declarations, and undeclared permissions', () => {
  expectValidationError(() => {
    const manifest = notesManifest()
    manifest.protocolVersion = '9.0'
    return validateManifest(manifest)
  }, /protocol/i)

  expectValidationError(() => {
    const manifest = notesManifest()
    manifest.permissions.push(manifest.permissions[0])
    return validateManifest(manifest)
  }, /duplicate/i)

  expectValidationError(() => {
    const manifest = notesManifest()
    manifest.capabilities[0].permissions = ['notes.undeclared']
    return validateManifest(manifest)
  }, /undeclared permission/i)

  expectValidationError(() => {
    const manifest = notesManifest()
    manifest.events[0].objectTypes = ['missing-object']
    return validateManifest(manifest)
  }, /undeclared object type/i)
})

test('enforces query and command semantics', () => {
  expectValidationError(() => {
    const manifest = notesManifest()
    manifest.capabilities[0].approval = 'always'
    return validateManifest(manifest)
  }, /cannot require approval/i)

  expectValidationError(() => {
    const manifest = notesManifest()
    manifest.capabilities[0].emits = ['note.created']
    return validateManifest(manifest)
  }, /cannot emit events/i)

  expectValidationError(() => {
    const manifest = notesManifest()
    manifest.capabilities[1].emits = []
    return validateManifest(manifest)
  }, /must declare emitted events/i)

  expectValidationError(() => {
    const manifest = notesManifest()
    manifest.coverage = 'read-only'
    return validateManifest(manifest)
  }, /read-only coverage/i)

  expectValidationError(() => {
    const manifest = notesManifest()
    manifest.capabilities.find((capability) => capability.id === 'notes.delete_note').approval = 'never'
    return validateManifest(manifest)
  }, /high-risk/i)
})

test('derives approval requirements from capability risk and approval declarations', () => {
  assert.equal(capabilityRequiresApproval({
    kind: 'command',
    risk: 'high',
    approval: 'always',
  }), true)
  assert.equal(capabilityRequiresApproval({
    kind: 'command',
    risk: 'medium',
    approval: 'conditional',
  }), true)
  assert.equal(capabilityRequiresApproval({
    kind: 'command',
    risk: 'low',
    approval: 'conditional',
  }), false)
  assert.equal(capabilityRequiresApproval({
    kind: 'command',
    risk: 'low',
    approval: 'never',
  }), false)
  assert.equal(capabilityRequiresApproval({
    kind: 'query',
    risk: 'read',
    approval: 'never',
  }), false)
})

test('formats and parses versioned ObjectRefs', () => {
  const ref = formatObjectRef('notes', 'note', 'note_001', '2026-12-31T10:15:00Z')
  assert.equal(ref, 'notes/note/note_001@2026-12-31T10:15:00Z')
  assert.deepEqual(parseObjectRef(ref), {
    partId: 'notes',
    objectType: 'note',
    objectId: 'note_001',
    version: '2026-12-31T10:15:00Z',
    raw: ref,
  })

  for (const invalid of [
    'notes/note/note_001',
    'Notes/note/note_001@1',
    'notes/note/note_001@1/extra',
    'notes/note/note_001@@1',
  ]) {
    expectValidationError(() => parseObjectRef(invalid), /ObjectRef/i)
  }
})
