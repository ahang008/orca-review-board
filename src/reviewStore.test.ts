import { Buffer } from 'node:buffer'
import { assert, test } from 'orca/testing'
import type { JsonValue } from 'orca/worker'
import { createReviewStore } from './reviewStore'
import { emptyStore, hashText, reconcileSessions } from './state'

function limitedStorage() {
  const values = new Map<string, JsonValue>()
  return {
    values,
    async get(key: string) { return values.get(key) ?? null },
    async set(key: string, value: JsonValue) {
      assert.ok(Buffer.byteLength(JSON.stringify(value)) <= 262144)
      values.set(key, value)
    }
  }
}

function sampleStore(count: number) {
  const sessions = Array.from({ length: count }, (_, i) => ({
    id: `session-${i}-${hashText('a' + i)}-${hashText('b' + i)}`,
    kind: 'chat' as const, agent: 'codex', rawState: 'done' as const,
    turnReviewOwner: 'human' as const,
    worktreeId: 'w', workspace: '工作区', repo: '', paneKey: '', title: '看板',
    prompt: `任务${i}`, lastAssistantMessage: `回复${i}`, updatedAt: 1797559000000 + i
  }))
  return reconcileSessions(emptyStore(), sessions, {
    now: 1797559358756, seedExistingDoneOnFirstRun: true
  }).store
}

test('migrates an existing board across the 256 KiB limit without losing dormant or manual decisions', async () => {
  const storage = limitedStorage()
  const legacy = sampleStore(380)
  const first = Object.values(legacy.records)[0]
  first.manualReopenAt = 1797559358756
  first.bucket = 'review'
  await storage.set('review-store-v1', JSON.parse(JSON.stringify(legacy)))
  const store = createReviewStore(storage)
  const before = await store.loadStore()
  assert.deepEqual(before, legacy)
  const larger = sampleStore(700)
  Object.assign(larger.records, before.records)
  assert.ok(Buffer.byteLength(JSON.stringify(larger)) > 262144)
  await store.saveStore(larger)
  assert.deepEqual(await createReviewStore(storage).loadStore(), larger)
  assert.deepEqual(await storage.get('review-store-v1'), legacy)
})

test('even compressed overflow fits per key and a failed final write preserves the last complete snapshot', async () => {
  const storage = limitedStorage()
  const old = sampleStore(7000)
  const store = createReviewStore(storage)
  await store.saveStore(old)
  assert.ok(storage.values.size > 1)
  const next = { ...old, records: { ...old.records } }
  const id = Object.keys(next.records)[0]
  next.records[id] = { ...next.records[id], bucket: 'review', manualReopenAt: 1797559399999 }
  const interrupted = createReviewStore({
    get: storage.get,
    async set(key, value) {
      if (key === 'review-store-v1-gzip') throw new Error('write interrupted')
      await storage.set(key, value)
    }
  })
  await interrupted.loadStore()
  await assert.rejects(interrupted.saveStore(next), /write interrupted/)
  const restarted = createReviewStore(storage)
  assert.deepEqual(await restarted.loadStore(), old)
  await restarted.saveStore(next)
  assert.deepEqual(await createReviewStore(storage).loadStore(), next)
})

test('a damaged compressed snapshot cannot silently reset the queue to the legacy copy', async () => {
  const storage = limitedStorage()
  await storage.set('review-store-v1', JSON.parse(JSON.stringify(sampleStore(1))))
  await storage.set('review-store-v1-gzip', { data: 'broken', parts: 1, slot: 1 })
  await assert.rejects(createReviewStore(storage).loadStore(), /存储不完整/)
  assert.equal(storage.values.size, 2)
})
