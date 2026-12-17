/**
 * Adds a vertical drag-resize handle to DSH's main chat composer (`[data-composer-card]`)
 * and defaults to a compact footprint inside short/embedded viewports (such as Twin Studio's
 * 4-pane theatre iframe) so the input box never obscures recent SA event cards.
 */

const STYLE_ID = 'dsh-superagent-composer-resize-style'
const HANDLE_ATTR = 'data-dt-composer-resizer'
const ENHANCED_ATTR = 'data-dt-composer-enhanced'
const MIN_TEXT_HEIGHT = 24
const COMPACT_DEFAULT_HEIGHT = 28

function storageKey(): string {
  try {
    return window.self !== window.top
      ? 'dsh-superagent:composer-height:embedded'
      : 'dsh-superagent:composer-height:standalone'
  } catch {
    return 'dsh-superagent:composer-height:embedded'
  }
}

function isCompactViewport(): boolean {
  try {
    if (window.self !== window.top) return true
  } catch {
    return true
  }
  return window.innerHeight < 580
}

function maxTextHeight(): number {
  return Math.max(120, Math.min(420, Math.floor(window.innerHeight * 0.58)))
}

function readSavedHeight(): number | null {
  try {
    const raw = window.localStorage.getItem(storageKey())
    if (!raw) return null
    const val = Number(raw)
    if (!Number.isFinite(val)) return null
    return Math.max(MIN_TEXT_HEIGHT, Math.min(maxTextHeight(), Math.round(val)))
  } catch {
    return null
  }
}

function saveHeight(px: number | null): void {
  try {
    if (px === null) window.localStorage.removeItem(storageKey())
    else window.localStorage.setItem(storageKey(), String(Math.round(px)))
  } catch {
    // ignore storage errors in restricted contexts
  }
}

function findScrollContainer(card: HTMLElement): HTMLElement | null {
  const input = card.querySelector<HTMLElement>('[data-composer-input]')
  if (!input) return null
  let cur: HTMLElement | null = input.parentElement
  while (cur && cur !== card) {
    const ov = window.getComputedStyle(cur).overflowY
    if (ov === 'auto' || ov === 'scroll' || cur.className.includes('scroll')) return cur
    cur = cur.parentElement
  }
  return input.parentElement
}

function applyHeight(card: HTMLElement, scrollEl: HTMLElement | null, heightPx: number | null): void {
  const seat = card.closest<HTMLElement>('[data-composer-seat]')
  const compact = isCompactViewport()
  seat?.classList.toggle('dt-composer-compact', compact)
  card.classList.toggle('dt-composer-compact-card', compact)
  const effective = heightPx ?? (compact ? COMPACT_DEFAULT_HEIGHT : null)
  if (effective !== null) {
    const clamped = Math.max(MIN_TEXT_HEIGHT, Math.min(maxTextHeight(), Math.round(effective)))
    card.style.setProperty('--dt-composer-input-h', `${clamped}px`)
    card.dataset.dtComposerSized = '1'
    if (scrollEl) {
      scrollEl.style.height = `${clamped}px`
      scrollEl.style.maxHeight = `${clamped}px`
      scrollEl.style.overflowY = 'auto'
    }
  } else {
    card.style.removeProperty('--dt-composer-input-h')
    delete card.dataset.dtComposerSized
    if (scrollEl) {
      scrollEl.style.removeProperty('height')
      scrollEl.style.removeProperty('max-height')
      scrollEl.style.removeProperty('overflow-y')
    }
  }
}

function ensureStyleElement(): HTMLStyleElement {
  let style = document.getElementById(STYLE_ID) as HTMLStyleElement | null
  if (style) return style
  style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = `
[data-composer-card][data-dt-composer-enhanced="1"] {
  position: relative;
}
[data-composer-card] > [${HANDLE_ATTR}="1"] {
  position: relative;
  height: 10px;
  margin: -6px 12px -4px;
  cursor: ns-resize;
  display: flex;
  align-items: center;
  justify-content: center;
  touch-action: none;
  user-select: none;
  z-index: 3;
}
[data-composer-card] > [${HANDLE_ATTR}="1"]::after {
  content: "";
  width: 36px;
  height: 3px;
  border-radius: 999px;
  background: var(--dsw-alias-border-l3, rgba(148, 163, 184, 0.35));
  transition: background-color 120ms ease, width 120ms ease;
}
[data-composer-card] > [${HANDLE_ATTR}="1"]:hover::after,
[data-composer-card].dt-composer-dragging > [${HANDLE_ATTR}="1"]::after {
  width: 56px;
  background: var(--dsw-alias-brand-primary, #3b82f6);
}
[data-composer-card].dt-composer-compact-card {
  gap: 4px !important;
  padding-top: 6px !important;
}
[data-composer-card].dt-composer-compact-card [data-composer-input] {
  min-height: 24px !important;
  padding-top: 2px !important;
  line-height: 20px !important;
}
[data-composer-seat].dt-composer-compact [data-composer-dock] {
  padding-top: 2px !important;
}
[data-composer-card][data-dt-composer-sized="1"] [data-composer-input] {
  min-height: 100% !important;
}
`
  document.head.appendChild(style)
  return style
}

export function installComposerResize(): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => {}
  ensureStyleElement()
  const cleanups: (() => void)[] = []

  const enhanceCard = (card: HTMLElement) => {
    if (card.getAttribute(ENHANCED_ATTR) === '1') {
      applyHeight(card, findScrollContainer(card), readSavedHeight())
      return
    }
    card.setAttribute(ENHANCED_ATTR, '1')
    const scrollEl = findScrollContainer(card)

    const handle = document.createElement('div')
    handle.setAttribute(HANDLE_ATTR, '1')
    handle.setAttribute('role', 'separator')
    handle.setAttribute('aria-orientation', 'horizontal')
    handle.setAttribute('aria-label', '拖动调整输入框高度')
    handle.title = '上下拖动调整输入框高度（双击恢复默认）'
    card.insertBefore(handle, card.firstChild)

    applyHeight(card, scrollEl, readSavedHeight())

    let dragging = false
    let startY = 0
    let startH = COMPACT_DEFAULT_HEIGHT

    const onPointerDown = (ev: PointerEvent) => {
      if (ev.button !== 0) return
      ev.preventDefault()
      ev.stopPropagation()
      const targetScroll = findScrollContainer(card)
      dragging = true
      startY = ev.clientY
      startH = targetScroll ? Math.max(MIN_TEXT_HEIGHT, targetScroll.getBoundingClientRect().height) : COMPACT_DEFAULT_HEIGHT
      card.classList.add('dt-composer-dragging')
      try { handle.setPointerCapture(ev.pointerId) } catch { /* ignore */ }
    }

    const onPointerMove = (ev: PointerEvent) => {
      if (!dragging) return
      const targetScroll = findScrollContainer(card)
      const deltaY = startY - ev.clientY
      const nextH = Math.max(MIN_TEXT_HEIGHT, Math.min(maxTextHeight(), Math.round(startH + deltaY)))
      applyHeight(card, targetScroll, nextH)
    }

    const endDrag = (ev: PointerEvent) => {
      if (!dragging) return
      dragging = false
      card.classList.remove('dt-composer-dragging')
      try { if (handle.hasPointerCapture(ev.pointerId)) handle.releasePointerCapture(ev.pointerId) } catch { /* ignore */ }
      const current = Number.parseFloat(card.style.getPropertyValue('--dt-composer-input-h'))
      if (Number.isFinite(current)) saveHeight(current)
    }

    const onDoubleClick = (ev: MouseEvent) => {
      ev.preventDefault()
      ev.stopPropagation()
      saveHeight(null)
      applyHeight(card, findScrollContainer(card), null)
    }

    handle.addEventListener('pointerdown', onPointerDown)
    handle.addEventListener('pointermove', onPointerMove)
    handle.addEventListener('pointerup', endDrag)
    handle.addEventListener('pointercancel', endDrag)
    handle.addEventListener('dblclick', onDoubleClick)

    cleanups.push(() => {
      handle.removeEventListener('pointerdown', onPointerDown)
      handle.removeEventListener('pointermove', onPointerMove)
      handle.removeEventListener('pointerup', endDrag)
      handle.removeEventListener('pointercancel', endDrag)
      handle.removeEventListener('dblclick', onDoubleClick)
      handle.remove()
      card.removeAttribute(ENHANCED_ATTR)
      card.classList.remove('dt-composer-dragging', 'dt-composer-compact-card')
      applyHeight(card, findScrollContainer(card), null)
    })
  }

  const scan = () => {
    document.querySelectorAll<HTMLElement>('[data-composer-card]').forEach(enhanceCard)
  }

  scan()
  const mo = new MutationObserver(() => { scan() })
  mo.observe(document.body, { childList: true, subtree: true })

  const onResize = () => {
    document.querySelectorAll<HTMLElement>('[data-composer-card]').forEach(card => {
      applyHeight(card, findScrollContainer(card), readSavedHeight())
    })
  }
  window.addEventListener('resize', onResize)

  return () => {
    mo.disconnect()
    window.removeEventListener('resize', onResize)
    while (cleanups.length) cleanups.pop()?.()
    document.getElementById(STYLE_ID)?.remove()
  }
}
