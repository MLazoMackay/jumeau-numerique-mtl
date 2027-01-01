import { type Endpoint, read } from './read'

self.onmessage = async (e: MessageEvent<{ id: number; kind: Endpoint; url: string }>) => {
  const { id, kind, url } = e.data
  try {
    const answer = await read(kind, url)
    const bufs = Object.values(answer.data).flatMap((x) => (ArrayBuffer.isView(x) ? [x.buffer as ArrayBuffer] : []))
    self.postMessage({ id, answer }, { transfer: bufs })
  } catch (err) {
    self.postMessage({ id, error: err instanceof Error ? err.message : String(err) })
  }
}
