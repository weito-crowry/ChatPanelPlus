export type BridgeSummaryPopoverPlacement = Readonly<{ top: number; left: number; width: number; maxHeight: number }>;

export function calculateBridgeSummaryPopoverPlacement(
  trigger: Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right'>,
  viewportWidth: number,
  viewportHeight: number,
  popoverHeight: number,
): BridgeSummaryPopoverPlacement {
  const padding = 12;
  const gap = 8;
  const width = Math.max(1, Math.min(320, viewportWidth - padding * 2));
  const horizontalInset = Math.min(padding, Math.max(0, (viewportWidth - width) / 2));
  const left = Math.max(horizontalInset, Math.min(trigger.right - width, viewportWidth - horizontalInset - width));
  const viewportMaxHeight = Math.max(1, Math.min(360, viewportHeight - padding * 2));
  const verticalInset = Math.min(padding, Math.max(0, (viewportHeight - viewportMaxHeight) / 2));
  const aboveSpace = Math.max(0, trigger.top - gap - verticalInset);
  const belowSpace = Math.max(0, viewportHeight - verticalInset - trigger.bottom - gap);
  const renderedHeight = Math.max(1, Math.min(popoverHeight, viewportMaxHeight));
  const aboveFits = aboveSpace >= renderedHeight;
  const belowFits = belowSpace >= renderedHeight;
  const placeAbove = aboveFits && !belowFits ? true : belowFits && !aboveFits ? false : aboveSpace >= belowSpace;
  const availableSpace = placeAbove ? aboveSpace : belowSpace;
  const maxHeight = Math.max(1, Math.min(viewportMaxHeight, availableSpace));
  const visibleHeight = Math.max(1, Math.min(popoverHeight, maxHeight));
  const inset = Math.min(padding, Math.max(0, (viewportHeight - visibleHeight) / 2));
  const proposedTop = placeAbove ? trigger.top - gap - visibleHeight : trigger.bottom + gap;
  const top = Math.max(inset, Math.min(proposedTop, viewportHeight - inset - visibleHeight));
  return { top, left, width, maxHeight };
}
