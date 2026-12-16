"use client"

import { AtomicCodeMirrorEditor, type AtomicCodeMirrorEditorHandle } from "@atomic-editor/editor"
import "@atomic-editor/editor/styles.css"
import { Prec } from "@codemirror/state"
import { EditorView, keymap, placeholder } from "@codemirror/view"
import React from "react"
import { linkPasteHandler } from "@/components/editor/extensions/linkPaste"
import { noteDocument, noteText, trailingLine } from "./extensions/trailingLine"
import styles from "./AtomicEditor.module.css"

const AUTO_HEIGHT_THEME = Prec.high(
  EditorView.theme({
    "&": {
      height: "auto",
    },
    ".cm-scroller": {
      overflow: "visible",
    },
    ".cm-content": {
      paddingBottom: "0",
    },
  }),
)

export type AtomicEditorHandle = AtomicCodeMirrorEditorHandle

export type AtomicEditorProps = {
  value?: string
  onUpdate?: (markdown: string) => void
  onLinkClick?: (url: string) => void
  placeholder?: string
  autofocus?: boolean
  focusNonce?: number
  autoHeight?: boolean
  className?: string
  documentId?: string | number | null
  initialSearchText?: string | null
  initialRevealText?: string | null
  pasteUrlAsMarkdown?: boolean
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
      autoHeight = false,
      className,
      documentId,
      initialSearchText = null,
      initialRevealText = null,
      pasteUrlAsMarkdown = false,
    },
    ref,
  ) {
    const editorHandleRef = React.useRef<AtomicCodeMirrorEditorHandle | null>(null)
    const onUpdateRef = React.useRef(onUpdate)
    onUpdateRef.current = onUpdate
    const pasteUrlAsMarkdownRef = React.useRef(pasteUrlAsMarkdown)
    pasteUrlAsMarkdownRef.current = pasteUrlAsMarkdown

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

      if (autoHeight) {
        next.push(AUTO_HEIGHT_THEME, trailingLine)
      }

      if (placeholderText) {
        next.push(placeholder(placeholderText))
      }

      next.push(linkPasteHandler(() => pasteUrlAsMarkdownRef.current))

      return next
    }, [autoHeight, placeholderText])

    const resolvedDocumentId =
      documentId === undefined || documentId === null ? value : String(documentId)

    React.useImperativeHandle(ref, () => editorHandleRef.current as AtomicEditorHandle, [])

    React.useEffect(() => {
      if (!autofocus) {
        return
      }

      let frameId = 0
      let timeoutId: number | undefined
      let attempts = 0

      const focusEditor = () => {
        if (editorHandleRef.current) {
          editorHandleRef.current.focus()
          return
        }

        attempts += 1
        if (attempts < 10) {
          timeoutId = window.setTimeout(focusEditor, 50)
        }
      }

      frameId = window.requestAnimationFrame(focusEditor)

      return () => {
        window.cancelAnimationFrame(frameId)
        if (timeoutId !== undefined) {
          window.clearTimeout(timeoutId)
        }
      }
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
        onUpdateRef.current?.(autoHeight ? noteText(markdown) : markdown)
      },
      [autoHeight],
    )

    return (
      <div className={`${styles.editor} ${autoHeight ? styles.autoHeight : ""} ${className ?? ""}`}>
        <AtomicCodeMirrorEditor
          documentId={resolvedDocumentId}
          nativeInput={autoHeight}
          markdownSource={autoHeight ? noteDocument(value) : value}
          onMarkdownChange={handleMarkdownChange}
          onLinkClick={handleLinkClick}
          editorHandleRef={editorHandleRef}
          extensions={extensions}
          initialSearchText={initialSearchText}
          initialRevealText={initialRevealText}
        />
      </div>
    )
  },
)
