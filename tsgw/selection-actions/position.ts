type Box = Pick<DOMRect, "top" | "bottom" | "left" | "width">;

export function selectionPosition(anchor: Box, size: Pick<DOMRect, "width" | "height">,
  view: Pick<DOMRect, "top" | "left" | "width" | "height">, preferAbove: boolean) {
  const gap = 8;
  const minY = view.top + gap;
  const maxY = view.top + view.height - size.height - gap;
  const above = anchor.top - size.height - gap;
  const below = anchor.bottom + gap;
  // If neither side fits, use the larger space, keeping the controls reachable.
  const up = above >= minY ? preferAbove || below > maxY : below > maxY && above - minY >= maxY - below;
  return {
    up,
    top: Math.max(minY, Math.min(up ? above : below, maxY)),
    left: Math.max(view.left + gap, Math.min(anchor.left + (anchor.width - size.width) / 2,
      view.left + view.width - size.width - gap)),
  };
}
