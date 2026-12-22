import { Buffer } from 'node:buffer'
import { gzipSync, gunzipSync } from 'node:zlib'
import type { OrcaWorkerApi } from 'orca/worker'
import { normalizeStore, type PersistedReviewStore } from './state'

// Keep the last uncompressed store intact. Only use it before the first successful save.
const LEGACY_KEY = 'review-store-v1'
const KEY = 'review-store-v1-gzip'
// Base64 is ASCII. Leave room under Orca's 256 KiB per-value limit for the JSON envelope.
const PART_SIZE = 255 * 1024
const INVALID_STORE = '审查看板存储不完整，已保留原数据'

/** All mutations run on the worker's serial queue, with a load before each save. */
export function createReviewStore(storage: Pick<OrcaWorkerApi['storage'], 'get' | 'set'>) {
  let activeSlot = 0

  async function loadStore(): Promise<PersistedReviewStore> {
    const head = await storage.get(KEY)
    if (head == null) return normalizeStore(await storage.get(LEGACY_KEY))
    if (
      typeof head !== 'object' || Array.isArray(head) || typeof head.data !== 'string' ||
      (head.slot !== 0 && head.slot !== 1) || typeof head.parts !== 'number' ||
      !Number.isSafeInteger(head.parts) || head.parts < 1
    ) throw new Error(INVALID_STORE)

    activeSlot = head.slot
    let data = head.data
    for (let i = 1; i < head.parts; i++) {
      const part = await storage.get(`${KEY}-${activeSlot}-${i}`)
      if (typeof part !== 'string') throw new Error(INVALID_STORE)
      data += part
    }
    try {
      const raw = JSON.parse(gunzipSync(Buffer.from(data, 'base64')).toString('utf8'))
      if (raw?.version !== 1 || !raw.records || typeof raw.records !== 'object' || Array.isArray(raw.records)) {
        throw new Error(INVALID_STORE)
      }
      return normalizeStore(raw)
    } catch {
      // Never replace unreadable data with an empty store or an older migration snapshot.
      throw new Error(INVALID_STORE)
    }
  }

  async function saveStore(store: PersistedReviewStore): Promise<void> {
    const data = gzipSync(JSON.stringify(store)).toString('base64')
    const parts = Math.ceil(data.length / PART_SIZE)
    const slot = 1 - activeSlot
    // Normally a single write. If even compressed data grows beyond one value, write
    // overflow parts to the other slot first so a failed write cannot tear the previous snapshot.
    for (let i = 1; i < parts; i++) {
      await storage.set(`${KEY}-${slot}-${i}`, data.slice(i * PART_SIZE, (i + 1) * PART_SIZE))
    }
    await storage.set(KEY, { data: data.slice(0, PART_SIZE), parts, slot })
    activeSlot = slot
  }

  return { loadStore, saveStore }
}
