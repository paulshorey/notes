"use client"

import { AtomicCodeMirrorEditor, type AtomicCodeMirrorEditorHandle } from "@atomic-editor/editor"
import "@atomic-editor/editor/styles.css"
import { Prec } from "@codemirror/state"
import { keymap, placeholder } from "@codemirror/view"
import React from "react"
import { noteDocument, noteText, trailingLine } from "./extensions/trailingLine"
import styles from "./AtomicEditor.module.css"

export type AtomicEditorHandle = AtomicCodeMirrorEditorHandle

export type AtomicEditorProps = {
  value?: string
  onUpdate?: (markdown: string) => void
  onLinkClick?: (url: string) => void
  placeholder?: string
  autofocus?: boolean
  focusNonce?: number
  noteMode?: boolean
  className?: string
  documentId?: string | number | null
  initialSearchText?: string | null
  initialRevealText?: string | null
  onRevealApplied?: () => void
}

export const AtomicEditor = React.forwardRef<AtomicEditorHandle, AtomicEditorProps>(
  function AtomicEditor(
    {
      value = "",
      onUpdate,
      onLinkClick,
      placeholder: placeholderText,
      autofocus = false,
      focusNonce = 0,
      noteMode = false,
      className,
      documentId,
      initialSearchText = null,
      initialRevealText = null,
      onRevealApplied,
    },
    ref,
  ) {
    const editorHandleRef = React.useRef<AtomicCodeMirrorEditorHandle | null>(null)
    const onUpdateRef = React.useRef(onUpdate)
    onUpdateRef.current = onUpdate

    const extensions = React.useMemo(() => {
      const next = [
        Prec.low(
          keymap.of([
            {
              key: "Escape",
              run(view) {
                const active = document.activeElement
                if (active instanceof HTMLElement && view.dom.contains(active)) {
                  active.blur()
                  return true
                }

                view.contentDOM.blur()
                return true
              },
            },
          ]),
        ),
      ]

      if (noteMode) {
        next.push(trailingLine)
      }

      if (placeholderText) {
        next.push(placeholder(placeholderText))
      }

      return next
    }, [noteMode, placeholderText])

    const resolvedDocumentId =
      documentId === undefined || documentId === null ? value : String(documentId)

    React.useImperativeHandle(ref, () => editorHandleRef.current as AtomicEditorHandle, [])

    React.useEffect(() => {
      const editor = editorHandleRef.current
      if (!editor || !initialRevealText) return
      editor.revealText(initialRevealText, { scroll: !noteMode })
      onRevealApplied?.()
    }, [initialRevealText, noteMode, onRevealApplied, resolvedDocumentId])

    React.useEffect(() => {
      // The child mounts its CodeMirror view before this effect runs.
      if (autofocus) editorHandleRef.current?.focus()
    }, [autofocus, focusNonce, resolvedDocumentId])

    const handleLinkClick = React.useCallback(
      (url: string) => {
        if (onLinkClick) {
          onLinkClick(url)
          return
        }

        window.open(url, "_blank", "noopener,noreferrer")
      },
      [onLinkClick],
    )

    const handleMarkdownChange = React.useCallback(
      (markdown: string) => {
        onUpdateRef.current?.(noteMode ? noteText(markdown) : markdown)
      },
      [noteMode],
    )

    return (
      <div className={`${styles.editor} ${noteMode ? styles.note : ""} ${className ?? ""}`}>
        <AtomicCodeMirrorEditor
          documentId={resolvedDocumentId}
          fileType="md"
          nativeInput
          markdownSource={noteMode ? noteDocument(value) : value}
          onMarkdownChange={handleMarkdownChange}
          onLinkClick={handleLinkClick}
          editorHandleRef={editorHandleRef}
          extensions={extensions}
          initialSearchText={initialSearchText}
        />
      </div>
    )
  },
)
