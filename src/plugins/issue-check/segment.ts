/** Splits an issue body into numbered Markdown segments (`S1`, `S2`, ...) so the model cites exact segment IDs. */

export interface BodySegment {
  id: string
  kind: 'heading' | 'code' | 'list' | 'paragraph'
  text: string
}

const MAX_SEGMENTS = 100
const MAX_TEXT = 4000

/**
 * Splits Markdown into block segments aligned with CommunityGovAgent's `segment_body`:
 * headings and fenced code blocks each become one segment; consecutive list items merge into one `list` segment;
 * paragraphs stay separate. Empty bodies return `[]`.
 */
export function segmentBody(body: string): BodySegment[] {
  const pieces: { kind: BodySegment['kind']; text: string }[] = []
  const lines = (body || '').replace(/\r\n?/g, '\n').split('\n')
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  let fenceLines: string[] = []
  let listLines: string[] = []
  let paraLines: string[] = []

  const flushList = () => {
    const text = listLines.map(line => line.trim()).filter(Boolean).join('\n')
    if (text) pieces.push({ kind: 'list', text })
    listLines = []
  }
  const flushPara = () => {
    const text = paraLines.map(line => line.trim()).filter(Boolean).join('\n')
    if (text) pieces.push({ kind: 'paragraph', text })
    paraLines = []
  }

  for (const rawLine of lines) {
    const line = rawLine.replace(/<!--[\s\S]*?-->/g, '')
    const trimmed = line.trim()
    if (inFence) {
      const close = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`)
      if (close.test(rawLine)) {
        const text = fenceLines.join('\n').trim()
        if (text) pieces.push({ kind: 'code', text })
        fenceLines = []
        inFence = false
      } else {
        fenceLines.push(rawLine)
      }
      continue
    }
    const open = /^\s*(`{3,}|~{3,})/.exec(rawLine)
    if (open) {
      flushList()
      flushPara()
      inFence = true
      fenceChar = open[1]![0]!
      fenceLen = open[1]!.length
      fenceLines = []
      continue
    }
    if (!trimmed) {
      flushList()
      flushPara()
      continue
    }
    const heading = /^#{1,6}\s+(.+?)\s*$/.exec(trimmed)
    if (heading) {
      flushList()
      flushPara()
      const text = heading[1]!.replace(/\s+#+\s*$/, '').trim()
      if (text) pieces.push({ kind: 'heading', text })
      continue
    }
    const listItem = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line)
    if (listItem) {
      flushPara()
      listLines.push(listItem[1]!.trim())
      continue
    }
    if (listLines.length && /^\s{2,}/.test(line)) {
      listLines.push(trimmed)
      continue
    }
    flushList()
    paraLines.push(trimmed)
  }
  if (inFence) {
    const text = fenceLines.join('\n').trim()
    if (text) pieces.push({ kind: 'code', text })
  }
  flushList()
  flushPara()

  if (!pieces.length && (body || '').trim()) {
    pieces.push({ kind: 'paragraph', text: body.trim() })
  }
  return pieces.slice(0, MAX_SEGMENTS).map((piece, index) => ({
    id: `S${index + 1}`,
    kind: piece.kind,
    text: piece.text.slice(0, MAX_TEXT),
  }))
}
