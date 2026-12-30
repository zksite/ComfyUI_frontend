import type { WidgetSizing } from '@comfyorg/graph-model/widgets'

import { useSettingStore } from '@/platform/settings/settingStore'

const TEXTAREA = {
  headerHeight: 24,
  visibleLines: 2,
  lineHeight: 1.5,
  paddingBottom: 8
} as const

export function textareaMinHeight(
  lines: number = TEXTAREA.visibleLines
): number {
  const configured = useSettingStore().get('Comfy.TextareaWidget.FontSize')
  const fontSize =
    Number.isFinite(configured) && configured > 0 ? configured : 10
  const visibleLines =
    Number.isFinite(lines) && lines > 0 ? lines : TEXTAREA.visibleLines
  return (
    TEXTAREA.headerHeight +
    visibleLines * TEXTAREA.lineHeight * fontSize +
    TEXTAREA.paddingBottom
  )
}

/** Raises a growable textarea row's minimum to {@link textareaMinHeight}. */
export function withTextareaFloor(
  sizing: WidgetSizing | undefined
): WidgetSizing | undefined {
  if (sizing?.kind !== 'growable') return sizing
  return {
    ...sizing,
    minHeight: Math.max(sizing.minHeight, textareaMinHeight())
  }
}
