"use client"

import dynamic from "next/dynamic"
import type { AtomicEditorProps } from "@/components/editor/AtomicEditor"
import type { DraftControlProps } from "../types"
import type { TextDraft } from "./draft"

const AtomicEditor = dynamic<AtomicEditorProps>(
  () => import("@/components/editor/AtomicEditor").then((mod) => mod.AtomicEditor),
  {
    ssr: false,
  },
)

interface TextEditorControlProps extends DraftControlProps<TextDraft> {
  /** Identifies the document being edited; a new value swaps the editor's content. */
  documentId: string | number
  takeFocusRequest?: () => boolean
  noteMode?: boolean
  revealText?: string | null
  onRevealApplied?: () => void
  placeholder?: string
}

/** The editor for an item's text. */
export function TextEditorControl({
  draft,
  onChange,
  documentId,
  takeFocusRequest,
  noteMode = false,
  revealText = null,
  onRevealApplied,
  placeholder,
}: TextEditorControlProps) {
  return (
    <AtomicEditor
      takeFocusRequest={takeFocusRequest}
      noteMode={noteMode}
      documentId={documentId}
      initialRevealText={revealText}
      onRevealApplied={onRevealApplied}
      placeholder={placeholder}
      value={draft.description}
      onUpdate={(description) => onChange(() => ({ description }))}
    />
  )
}
