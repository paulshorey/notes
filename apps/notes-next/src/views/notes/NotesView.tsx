"use client"

import { useEffect, useEffectEvent, useRef, useState } from "react"
import { ItemEditor } from "@/components/items/ItemEditor"
import { useItemsAppStore } from "@/stores/itemsAppStore"
import { isEmptyDraft, type OpenItemKey } from "@/stores/openItems"
import { useItemsWorkspace } from "@/workspace/ItemsWorkspaceProvider"
import {
  positionStackForWorkspaceRestore,
  resolveInitialScrollTarget,
  scrollCardIntoView,
} from "./noteStackScroll"
import { trackKeyboardPadding } from "./notesKeyboardPadding"
import styles from "./NotesView.module.css"

const isCloseButtonEvent = (target: EventTarget | null) =>
  target instanceof Element && target.closest('[data-close-entry="true"]') !== null

/**
 * The `note` view stacks every open entry vertically, each sized to its content with
 * its own toolbar and background autosave.
 */
export function NotesView() {
  const { activeKey, activeWorkspaceId, focusEntryInStore, handleCloseOpenItem, openItems } =
    useItemsWorkspace()
  const openRequestCount = useItemsAppStore((state) => state.openRequestCount)
  const stackRef = useRef<HTMLDivElement | null>(null)
  const cardRefs = useRef(new Map<OpenItemKey, HTMLDivElement>())
  const seenOpenRequestRef = useRef(openRequestCount)
  const scrolledWorkspaceIdRef = useRef<number | null | undefined>(undefined)
  const [explicitFocus, setExplicitFocus] = useState<{
    key: OpenItemKey | null
    nonce: number
  }>(() => ({ key: activeKey, nonce: openRequestCount }))

  const hasOpenItems = openItems.length > 0

  useEffect(() => {
    if (stackRef.current) return trackKeyboardPadding(stackRef.current)
  }, [hasOpenItems])

  useEffect(() => {
    if (scrolledWorkspaceIdRef.current === activeWorkspaceId || openItems.length === 0) return
    const targetKey = resolveInitialScrollTarget(openItems, activeKey)
    const targetEntry =
      targetKey === null ? null : (openItems.find((entry) => entry.key === targetKey) ?? null)
    const respectRevealMatch = Boolean(targetEntry?.revealText)
    const frameId = window.requestAnimationFrame(() => {
      scrolledWorkspaceIdRef.current = activeWorkspaceId
      positionStackForWorkspaceRestore({
        stack: stackRef.current,
        targetCard: targetKey === null ? null : (cardRefs.current.get(targetKey) ?? null),
        respectRevealMatch,
      })
    })
    return () => window.cancelAnimationFrame(frameId)
  }, [activeKey, activeWorkspaceId, openItems])

  const positionOpenedCard = useEffectEvent(() => {
    // The mounted editor may acknowledge this reveal before the stack's effect runs.
    const targetKey = activeKey
    const targetEntry = openItems.find((entry) => entry.key === targetKey) ?? null
    setExplicitFocus((current) => ({ key: targetKey, nonce: current.nonce + 1 }))
    if (targetKey === null) return
    const respectRevealMatch = Boolean(targetEntry?.revealText)

    const frameId = window.requestAnimationFrame(() => {
      scrolledWorkspaceIdRef.current = activeWorkspaceId
      const card = cardRefs.current.get(targetKey)
      if (!card) return
      const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches
      scrollCardIntoView(card, {
        behavior: reducedMotion ? "auto" : "smooth",
        respectRevealMatch,
      })
    })
    return () => window.cancelAnimationFrame(frameId)
  })

  useEffect(() => {
    if (openRequestCount === seenOpenRequestRef.current) return
    seenOpenRequestRef.current = openRequestCount
    return positionOpenedCard()
    // The installed lint rule predates stable Effect Events.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeWorkspaceId, openRequestCount])

  const handleCardInteract = (key: OpenItemKey, target: EventTarget | null) => {
    if (isCloseButtonEvent(target)) return
    setExplicitFocus((current) =>
      current.key === null ? current : { key: null, nonce: current.nonce },
    )
    if (key !== activeKey) focusEntryInStore(key)
  }

  if (!hasOpenItems) {
    return (
      <div className={styles.stack}>
        <div className={styles.card}>
          <ItemEditor autoHeight />
        </div>
      </div>
    )
  }

  const multipleOpen = openItems.length > 1

  return (
    <div ref={stackRef} className={styles.stack} data-testid="notes-editor-stack">
      {openItems.map((entry) => {
        const isActive = entry.key === activeKey
        const wantsExplicitFocus = explicitFocus.key === entry.key && entry.autofocus
        return (
          <div
            key={entry.key}
            ref={(node) => {
              if (node) cardRefs.current.set(entry.key, node)
              else cardRefs.current.delete(entry.key)
            }}
            className={`${styles.card} ${multipleOpen ? styles.cardStacked : ""}`}
            data-entry-key={entry.key}
            data-active={isActive ? "true" : undefined}
            onClickCapture={(event) => handleCardInteract(entry.key, event.target)}
            onFocusCapture={(event) => handleCardInteract(entry.key, event.target)}
          >
            <ItemEditor
              entry={entry}
              autoHeight
              editorAutofocus={wantsExplicitFocus}
              editorFocusNonce={wantsExplicitFocus ? explicitFocus.nonce : 0}
              canClose={multipleOpen || !isEmptyDraft(entry)}
              onCloseEntry={() => handleCloseOpenItem(entry.key)}
            />
          </div>
        )
      })}
    </div>
  )
}
