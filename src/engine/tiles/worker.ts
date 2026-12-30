import { fetchTile } from './codec'

self.onmessage = async (e: MessageEvent<{ id: number; url: string }>) => {
  const { id, url } = e.data
  try {
    const data = await fetchTile(url)
    const bufs = [...new Set(Object.values(data.arrays).map((a) => a.buffer as ArrayBuffer))]
    self.postMessage({ id, data }, { transfer: bufs })
  } catch (err) {
    self.postMessage({ id, error: String(err) })
  }
}
