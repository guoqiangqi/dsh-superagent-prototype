/**
 * Single canonical CommonMark block-first outbound `@mention` sanitizer shared across:
 * 1. `superagent` `GitcodeClient` (`json` / `form` HTTP write choke point),
 * 2. `superagent` bundled Worker `gitcode` CLI (`gitcode-cli.mjs`), and
 * 3. `packages/twin-studio` `GitcodeTwinClient` & `id-rewriter.ts`.
 *
 * NOTE: `sanitizeTwinOutboundMentions` and `sanitizeTwinWritePayload` are intentionally self-contained
 * (zero outer free-variable references) so `gitcode-workspace.ts` can embed `.toString()` directly into
 * the standalone worker `gitcode-cli.mjs` script without code duplication or drift (`B1`, `B4`, `B5`, `M1`).
 */

export interface TwinOutboundMentionFilterOptions {
  readonly enabled?: boolean
  readonly twinMode?: boolean
  readonly safeMentionLogins?: readonly string[]
  readonly twinSafeMentionLogins?: readonly string[]
  readonly agentLogin?: string
  readonly login?: string
  readonly syncBotLogin?: string
  readonly trustedMirrorBots?: readonly string[]
}

export function sanitizeTwinOutboundMentions(
  markdown: string,
  options?: TwinOutboundMentionFilterOptions,
): string {
  const isActive = options?.enabled === true || options?.twinMode === true
  if (!markdown || !isActive) return markdown

  const allowedLower = new Set<string>(['agent', 'cann-robot', 'cann-twin-ci-bot'])
  for (const candidate of [
    options?.agentLogin,
    options?.login,
    options?.syncBotLogin,
    ...(options?.trustedMirrorBots ?? []),
    ...(options?.safeMentionLogins ?? []),
    ...(options?.twinSafeMentionLogins ?? []),
  ]) {
    if (typeof candidate === 'string' && candidate.trim()) {
      allowedLower.add(candidate.trim().toLowerCase())
    }
  }

  // Pass 1: Line-level CommonMark block splitter
  // - Fenced code blocks (` ``` ` / ` ~~~ `, including blockquote-nested `> ``` `)
  // - 4-space / tab indented code blocks after blank lines or document start (CommonMark §4.4)
  // - Blank lines (including blank blockquote lines `>`) terminate prose paragraphs so unclosed
  //   inline backticks NEVER swallow mentions across paragraphs (`P-01`).
  const lineTokens = markdown.match(/[^\r\n]*(?:\r?\n|$)/g) ?? [markdown]
  const rawBlocks: Array<{ readonly code: boolean; readonly text: string }> = []
  let proseBuf: string[] = []
  let codeBuf: string[] = []
  let indentTrailingBlanks: string[] = []
  let activeFence: { readonly char: '`' | '~'; readonly len: number; readonly bqDepth: number } | null = null
  let inIndentedCode = false
  let canStartIndentedCode = true

  const flushProse = (): void => {
    if (proseBuf.length > 0) {
      rawBlocks.push({ code: false, text: proseBuf.join('') })
      proseBuf = []
    }
  }

  for (const rawLine of lineTokens) {
    if (!rawLine) continue
    const lineNoEol = rawLine.replace(/\r?\n$/, '')
    const bqPrefixMatch = /^((?: {0,3}> ?)*)(.*)$/.exec(lineNoEol)
    const bqPrefix = bqPrefixMatch?.[1] ?? ''
    const bqDepth = (bqPrefix.match(/>/g) ?? []).length
    const innerLine = bqPrefixMatch?.[2] ?? lineNoEol
    const isBlank = /^[ \t]*$/.test(innerLine)

    if (activeFence) {
      if (bqDepth < activeFence.bqDepth) {
        // Leaving the enclosing blockquote implicitly closes the blockquote-scoped fenced block
        rawBlocks.push({ code: true, text: codeBuf.join('') })
        codeBuf = []
        activeFence = null
      } else {
        codeBuf.push(rawLine)
        const closeRe = new RegExp(`^ {0,3}${activeFence.char}{${activeFence.len},}[ \\t]*$`)
        if (closeRe.test(innerLine)) {
          rawBlocks.push({ code: true, text: codeBuf.join('') })
          codeBuf = []
          activeFence = null
          canStartIndentedCode = true
        }
        continue
      }
    }

    if (inIndentedCode) {
      if (isBlank) {
        indentTrailingBlanks.push(rawLine)
        continue
      }
      if (/^(?: {4,}|\t)/.test(innerLine)) {
        if (indentTrailingBlanks.length > 0) {
          codeBuf.push(...indentTrailingBlanks)
          indentTrailingBlanks = []
        }
        codeBuf.push(rawLine)
        continue
      }
      rawBlocks.push({ code: true, text: codeBuf.join('') })
      codeBuf = []
      inIndentedCode = false
      if (indentTrailingBlanks.length > 0) {
        rawBlocks.push({ code: true, text: indentTrailingBlanks.join('') })
        indentTrailingBlanks = []
      }
      canStartIndentedCode = true
    }

    if (isBlank) {
      flushProse()
      rawBlocks.push({ code: true, text: rawLine })
      canStartIndentedCode = true
      continue
    }

    if (canStartIndentedCode && /^(?: {4,}|\t)/.test(innerLine)) {
      flushProse()
      inIndentedCode = true
      codeBuf.push(rawLine)
      canStartIndentedCode = false
      continue
    }

    const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(innerLine)
    if (openMatch) {
      const fenceRun = openMatch[1]!
      const info = openMatch[2] ?? ''
      const fenceChar = fenceRun[0] as '`' | '~'
      if (fenceChar === '~' || !info.includes('`')) {
        flushProse()
        activeFence = { char: fenceChar, len: fenceRun.length, bqDepth }
        codeBuf.push(rawLine)
        canStartIndentedCode = false
        continue
      }
    }

    proseBuf.push(rawLine)
    canStartIndentedCode = false
  }

  if (codeBuf.length > 0) {
    rawBlocks.push({ code: true, text: codeBuf.join('') })
  }
  if (indentTrailingBlanks.length > 0) {
    rawBlocks.push({ code: true, text: indentTrailingBlanks.join('') })
  }
  flushProse()

  // Pass 2: Paragraph-scoped inline scanner (never crosses blank-line paragraph boundaries)
  const sanitizeParagraph = (seg: string): string => {
    let out = ''
    let i = 0
    const n = seg.length

    const matchHandleAt = (offset: number): string | null => {
      const m = /^([A-Za-z0-9](?:[A-Za-z0-9_-]|\.[A-Za-z0-9_-]){0,254})/.exec(seg.slice(offset))
      if (!m) return null
      const handle = m[1]!
      const afterChar = seg[offset + handle.length] ?? ''
      if (afterChar === '@' || /[A-Za-z0-9_-]/.test(afterChar)) return null
      return handle
    }

    const emitEscapedHandle = (handle: string): void => {
      if (out.endsWith('`')) out += ' '
      out += `\`@${handle}\``
    }

    while (i < n) {
      const ch = seg[i]!

      // 2a. Backslash escape: `\@alice` renders to literal `@alice` in HTML text nodes (`P-03`), so sanitize it!
      if (ch === '\\' && i + 1 < n) {
        if (seg[i + 1] === '@') {
          const handle = matchHandleAt(i + 2)
          if (handle) {
            if (allowedLower.has(handle.toLowerCase())) {
              out += `\\@${handle}`
            } else {
              emitEscapedHandle(handle)
            }
            i += 2 + handle.length
            continue
          }
        }
        out += seg.slice(i, i + 2)
        i += 2
        continue
      }

      // 2b. Closed HTML comment `<!-- ... -->` (unclosed `<!--` is NOT a comment -> `P-02`!)
      if (ch === '<' && seg.startsWith('<!--', i)) {
        const closeIdx = seg.indexOf('-->', i + 4)
        if (closeIdx !== -1) {
          out += seg.slice(i, closeIdx + 3)
          i = closeIdx + 3
          continue
        }
        out += '<!--'
        i += 4
        continue
      }

      // 2c. Autolink `<https://...>` / `<mailto:...>` or closed HTML tag `<tag attr="@alice">` (`P-10`)
      if (ch === '<') {
        const autoMatch = /^<(?:https?:\/\/|mailto:)[^>\s]+>/i.exec(seg.slice(i))
        if (autoMatch) {
          out += autoMatch[0]
          i += autoMatch[0].length
          continue
        }
        const tagMatch = /^<\/?[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/.exec(
          seg.slice(i),
        )
        if (tagMatch) {
          out += tagMatch[0]
          i += tagMatch[0].length
          continue
        }
      }

      // 2d. Multi-backtick inline code span within this single paragraph (exact K-backtick matching per CommonMark §6.1)
      if (ch === '`') {
        let k = 1
        while (i + k < n && seg[i + k] === '`') k++
        let j = i + k
        let matchedEnd = -1
        while (j < n) {
          if (seg[j] === '`') {
            let run = 1
            while (j + run < n && seg[j + run] === '`') run++
            if (run === k) {
              matchedEnd = j + run
              break
            }
            j += run
          } else {
            j++
          }
        }
        if (matchedEnd !== -1) {
          out += seg.slice(i, matchedEnd)
          i = matchedEnd
        } else {
          out += seg.slice(i, i + k)
          i += k
        }
        continue
      }

      // 2e. Markdown link destination `](url)` -> keep URL untouched while `[label]` was scanned
      if (ch === ']' && seg[i + 1] === '(') {
        let depth = 1
        let j = i + 2
        while (j < n && depth > 0 && seg[j] !== '\n') {
          if (seg[j] === '\\' && j + 1 < n) {
            j += 2
            continue
          }
          if (seg[j] === '(') depth++
          else if (seg[j] === ')') depth--
          j++
        }
        if (depth === 0) {
          out += seg.slice(i, j)
          i = j
          continue
        }
      }

      // 2f. Bare URL `https://...` / `http://...`
      if ((ch === 'h' || ch === 'H') && /^https?:\/\/\S+/i.test(seg.slice(i))) {
        const urlMatch = /^https?:\/\/[^\s)>\]"]+/i.exec(seg.slice(i))
        if (urlMatch) {
          out += urlMatch[0]
          i += urlMatch[0].length
          continue
        }
      }

      // 2g. Bare `@handle` mention candidate (`P-07`, `P-08`: note closing backtick in `prev` does NOT suppress `@`!)
      if (ch === '@') {
        const prev = i > 0 ? seg[i - 1]! : ''
        if (!prev || !/[A-Za-z0-9_./-]/u.test(prev)) {
          const handle = matchHandleAt(i + 1)
          if (handle) {
            if (allowedLower.has(handle.toLowerCase())) {
              out += `@${handle}`
            } else {
              emitEscapedHandle(handle)
            }
            i += 1 + handle.length
            continue
          }
        }
      }

      out += ch
      i++
    }
    return out
  }

  // Protect multi-line closed HTML comments (`<!-- ... -->`) spanning blank lines before paragraph scanning
  const fullJoined = rawBlocks
    .map(b => (b.code ? b.text : sanitizeParagraph(b.text)))
    .join('')

  // If no multi-line closed HTML comment crossed a blank line, `fullJoined` is already final;
  // otherwise restore verbatim any closed `<!-- ... -->` blocks that existed outside code blocks in `markdown`.
  if (!markdown.includes('<!--') || !markdown.includes('-->')) {
    return fullJoined
  }

  // Re-run with closed multi-line HTML comments masked by equal-length placeholders outside fenced/indented code
  const commentVault: string[] = []
  const maskedBlocks: Array<{ readonly code: boolean; readonly text: string }> = []
  let nonCodeAcc = ''
  const flushNonCodeAcc = (): void => {
    if (!nonCodeAcc) return
    const masked = nonCodeAcc.replace(/<!--[\s\S]*?-->/g, m => {
      const idx = commentVault.length
      commentVault.push(m)
      return `\u0000TWINCMT${idx}\u0000`
    })
    // Split masked non-code text on blank-line paragraph boundaries
    const parts = masked.split(/(\r?\n(?:[ \t]*(?:>[ \t]*)*)\r?\n)/)
    for (let p = 0; p < parts.length; p++) {
      const part = parts[p]!
      if (!part) continue
      maskedBlocks.push({ code: p % 2 === 1, text: part })
    }
    nonCodeAcc = ''
  }

  for (const blk of rawBlocks) {
    if (blk.code && !/^(?:[ \t]*(?:>[ \t]*)*)\r?\n?$/.test(blk.text)) {
      flushNonCodeAcc()
      maskedBlocks.push(blk)
    } else {
      nonCodeAcc += blk.text
    }
  }
  flushNonCodeAcc()

  const sanitizedMasked = maskedBlocks
    .map(b => (b.code ? b.text : sanitizeParagraph(b.text)))
    .join('')

  return sanitizedMasked.replace(/\u0000TWINCMT(\d+)\u0000/g, (_m, idxStr) => commentVault[Number(idxStr)] ?? '')
}

export function sanitizeTwinWritePayload(
  path: string,
  value: unknown,
  filter?: TwinOutboundMentionFilterOptions,
  sanitizeText: (md: string, opts?: TwinOutboundMentionFilterOptions) => string = sanitizeTwinOutboundMentions,
): unknown {
  const isActive = filter?.enabled === true || filter?.twinMode === true
  if (!isActive || value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const cleanPath = path.replace(/^\/+/, '').toLowerCase()
  if (cleanPath.startsWith('contents/') || cleanPath.includes('/contents/')) return value

  const rec = value as Record<string, unknown>
  let mutated = false
  const copy: Record<string, unknown> = { ...rec }

  for (const textKey of ['title', 'body', 'note'] as const) {
    if (typeof copy[textKey] === 'string') {
      const nextVal = sanitizeText(copy[textKey] as string, filter)
      if (nextVal !== copy[textKey]) {
        copy[textKey] = nextVal
        mutated = true
      }
    }
  }

  if (Array.isArray(copy.comments)) {
    let commentsMutated = false
    const nextComments = copy.comments.map(item => {
      if (item && typeof item === 'object' && !Array.isArray(item) && typeof (item as Record<string, unknown>).body === 'string') {
        const cObj = item as Record<string, unknown>
        const nextBody = sanitizeText(cObj.body as string, filter)
        if (nextBody !== cObj.body) {
          commentsMutated = true
          return { ...cObj, body: nextBody }
        }
      }
      return item
    })
    if (commentsMutated) {
      copy.comments = nextComments
      mutated = true
    }
  }

  return mutated ? copy : value
}
