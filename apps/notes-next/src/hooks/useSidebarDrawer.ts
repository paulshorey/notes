import { useCallback, useLayoutEffect, useState } from "react"
import { SIDEBAR_OVERLAY_MEDIA_QUERY, SIDEBAR_PHONE_MEDIA_QUERY } from "@/constants/items"
import { useItemsAppStore } from "@/stores/itemsAppStore"

export function useSidebarDrawer() {
  const [drawerMode, setDrawerMode] = useState(false)
  const [phoneMode, setPhoneMode] = useState(false)
  const setOpen = useItemsAppStore((state) => state.setResultsListVisible)

  useLayoutEffect(() => {
    const drawerQuery = window.matchMedia(SIDEBAR_OVERLAY_MEDIA_QUERY)
    const phoneQuery = window.matchMedia(SIDEBAR_PHONE_MEDIA_QUERY)

    const syncSidebarMode = () => {
      setDrawerMode(drawerQuery.matches)
      // Apply the default only when crossing between drawer and desktop modes.
      setOpen(!drawerQuery.matches)
    }

    const syncPhoneMode = () => setPhoneMode(phoneQuery.matches)

    syncSidebarMode()
    syncPhoneMode()
    drawerQuery.addEventListener("change", syncSidebarMode)
    phoneQuery.addEventListener("change", syncPhoneMode)
    return () => {
      drawerQuery.removeEventListener("change", syncSidebarMode)
      phoneQuery.removeEventListener("change", syncPhoneMode)
    }
  }, [setOpen])

  const closeIfDrawer = useCallback(() => {
    if (drawerMode) {
      setOpen(false)
    }
  }, [drawerMode, setOpen])

  return { drawerMode, phoneMode, closeIfDrawer }
}
