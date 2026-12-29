import { fetchTile } from './codec'

const ctl = new Map<number, AbortController>()
self.onmessage = async (e: MessageEvent<{ id: number; url?: string; abort?: boolean }>) => {
  const { id, url, abort } = e.data
  if (abort) return ctl.get(id)?.abort()
  const c = new AbortController()
  ctl.set(id, c)
  try {
    const data = await fetchTile(url!, c.signal)
    const bufs = [...new Set(Object.values(data.arrays).map((a) => a.buffer as ArrayBuffer))]
    self.postMessage({ id, data }, { transfer: bufs })
  } catch (err) {
    self.postMessage({ id, error: String(err), aborted: c.signal.aborted })
  } finally {
    ctl.delete(id)
  }
}
