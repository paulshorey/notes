"use client"

import { useEffect, useRef, useState } from "react"
import { ItemEditor } from "@/components/items/ItemEditor"
import { useItemsAppStore } from "@/stores/itemsAppStore"
import { isEmptyDraft, type OpenItemKey } from "@/stores/openItems"
import { useItemsWorkspace } from "@/workspace/ItemsWorkspaceProvider"
import { resolveInitialScrollTarget, scrollCardIntoView } from "./noteStackScroll"
import styles from "./NotesView.module.css"

const isCloseButtonEvent = (target: EventTarget | null) =>
  target instanceof Element && target.closest('[data-close-entry="true"]') !== null

/**
 * The `note` view stacks every open entry vertically, each sized to its content with
 * its own toolbar and background autosave.
 */
export function NotesView() {
  const { activeKey, focusEntryInStore, handleCloseOpenItem, openItems } = useItemsWorkspace()
  const openRequestCount = useItemsAppStore((state) => state.openRequestCount)
  const cardRefs = useRef(new Map<OpenItemKey, HTMLDivElement>())
  const seenOpenRequestRef = useRef(openRequestCount)
  const didInitialScrollRef = useRef(false)
  const [explicitFocus, setExplicitFocus] = useState<{
    key: OpenItemKey | null
    nonce: number
  }>(() => ({ key: activeKey, nonce: openRequestCount }))

  useEffect(() => {
    if (didInitialScrollRef.current || openItems.length === 0) return
    const targetKey = resolveInitialScrollTarget(openItems, activeKey)
    if (targetKey === null) {
      didInitialScrollRef.current = true
      return
    }
    const targetEntry = openItems.find((entry) => entry.key === targetKey) ?? null
    const respectRevealMatch = Boolean(targetEntry?.revealText)
    const frameId = window.requestAnimationFrame(() => {
      didInitialScrollRef.current = true
      const card = cardRefs.current.get(targetKey)
      if (!card) return
      scrollCardIntoView(card, { behavior: "auto", respectRevealMatch })
    })
    return () => window.cancelAnimationFrame(frameId)
  }, [activeKey, openItems])

  useEffect(() => {
    if (openRequestCount === seenOpenRequestRef.current) return
    seenOpenRequestRef.current = openRequestCount
    const { activeKey: targetKey, openItems: currentItems } = useItemsAppStore.getState()
    const targetEntry = currentItems.find((entry) => entry.key === targetKey) ?? null
    setExplicitFocus({ key: targetKey, nonce: openRequestCount })
    if (targetKey === null) return
    const respectRevealMatch = Boolean(targetEntry?.revealText)

    const frameId = window.requestAnimationFrame(() => {
      didInitialScrollRef.current = true
      const card = cardRefs.current.get(targetKey)
      if (!card) return
      const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches
      scrollCardIntoView(card, {
        behavior: reducedMotion ? "auto" : "smooth",
        respectRevealMatch,
      })
    })
    return () => window.cancelAnimationFrame(frameId)
  }, [openRequestCount])

  const handleCardInteract = (key: OpenItemKey, target: EventTarget | null) => {
    if (isCloseButtonEvent(target)) return
    setExplicitFocus((current) =>
      current.key === null ? current : { key: null, nonce: current.nonce },
    )
    if (key !== activeKey) focusEntryInStore(key)
  }

  if (openItems.length === 0) {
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
    <div className={styles.stack} data-testid="notes-editor-stack">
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
