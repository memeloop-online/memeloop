/** Let an inner result/code pane consume its scroll before paging its parent history. */
export function canScrollInside(target: EventTarget | null, viewport: HTMLElement, deltaY: number): boolean {
  let node = target instanceof Element ? target : null;
  while (node && node !== viewport) {
    if (node.scrollHeight > node.clientHeight && (deltaY < 0 ? node.scrollTop > 0 : node.scrollTop + node.clientHeight < node.scrollHeight)) return true;
    node = node.parentElement;
  }
  return false;
}

export const historyAnchorSelector = '[data-memeloop-message-id], [data-memeloop-history-anchor]';

/** An expanded group's box cannot anchor insertions inside that group. Prefer visible leaves. */
export function captureHistoryAnchor(viewport: HTMLElement, direction: 'before' | 'after', preferVisibleTools = false) {
  const viewportRect = viewport.getBoundingClientRect();
  const visible = [...viewport.querySelectorAll<HTMLElement>(historyAnchorSelector)].filter(node => {
    const rect = node.getBoundingClientRect();
    return rect.bottom > viewportRect.top && rect.top < viewportRect.bottom;
  });
  const leaves = visible.filter(node => !visible.some(child => child !== node && node.contains(child)));
  // Context added around a folded group must not take the anchor away from
  // tool cards after the user expands that group.
  const tools = preferVisibleTools ? leaves.filter(node => node.dataset.memeloopHistoryAnchor?.startsWith('call:')) : [];
  const candidates = tools.length ? tools : leaves;
  const node = direction === 'before' ? candidates[0] : candidates.at(-1);
  return node
    ? {
      key: node.dataset.memeloopHistoryAnchor ?? node.dataset.memeloopMessageId,
      pixelOffset: node.getBoundingClientRect().top - viewportRect.top,
    }
    : undefined;
}
