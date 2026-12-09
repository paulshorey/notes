"use client"

import { usePathname, useRouter } from "next/navigation"
import { FilterablePicker } from "@/components/ui/FilterablePicker"
import { ITEM_VIEWS, viewForPath } from "@/views/registry"

const viewOptions = ITEM_VIEWS.map(({ route, kind }) => ({ id: route, label: kind }))

export function ViewSwitcher({
  triggerClassName,
  onChange,
}: {
  triggerClassName?: string
  onChange: () => void
}) {
  const active = viewForPath(usePathname())
  const router = useRouter()

  return (
    <FilterablePicker
      variant="prominent"
      value={active.kind}
      triggerClassName={triggerClassName}
      triggerLabel="jot.new"
      triggerAriaLabel={`jot.new ${active.kind}, content type`}
      listboxAriaLabel="Content types"
      options={viewOptions}
      selectedIds={[active.route]}
      onSelectOption={({ id }) => {
        if (id === active.route) return
        router.push(String(id))
        onChange()
      }}
      placement={["bottom-start", "bottom-end", "top-start", "top-end"]}
    />
  )
}
