import {
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useCallback,
  useMemo,
} from "react";
import type { DebugEvent } from "../../../../redux/debugSlice/types";

export const DEFAULT_ROW_HEIGHT = 55;
export const OVERSCAN_COUNT = 5;
const SCROLL_AWAY_THRESHOLD = 10;

export interface UseVirtualTimelineOptions {
  items: DebugEvent[];
  defaultHeight?: number;
  overscan?: number;
}

export interface UseVirtualTimelineResult {
  containerRef: React.RefObject<HTMLDivElement | null>;
  visibleItems: { event: DebugEvent; index: number }[];
  topSpacerHeight: number;
  bottomSpacerHeight: number;
  totalHeight: number;
  newEventsCount: number;
  isScrolledAway: boolean;
  scrollToTop: () => void;
  handleMeasure: (id: string, height: number) => void;
  handleScroll: () => void;
}

interface ScrollAnchor {
  id: string;
  viewportOffset: number;
}

function scheduleDeferred(cb: () => void): { cancel: () => void } {
  if (typeof requestAnimationFrame === "function") {
    const id = requestAnimationFrame(cb);
    return { cancel: () => cancelAnimationFrame(id) };
  }
  const timer = setTimeout(cb, 0);
  return { cancel: () => clearTimeout(timer) };
}

function getRowHeight(
  heights: Map<string, number>,
  id: string,
  defaultHeight: number
): number {
  return heights.get(id) || defaultHeight;
}

function computeOffsetAtIndex(
  items: DebugEvent[],
  targetIndex: number,
  heights: Map<string, number>,
  defaultHeight: number
): number {
  let offset = 0;
  const limit = Math.min(targetIndex, items.length);
  for (let i = 0; i < limit; i++) {
    offset += getRowHeight(heights, items[i].id, defaultHeight);
  }
  return offset;
}

function computeTotalHeight(
  items: DebugEvent[],
  heights: Map<string, number>,
  defaultHeight: number
): number {
  return computeOffsetAtIndex(items, items.length, heights, defaultHeight);
}

function captureVirtualAnchorAtScroll(
  items: DebugEvent[],
  heights: Map<string, number>,
  defaultHeight: number,
  scrollTop: number
): ScrollAnchor | null {
  if (items.length === 0) return null;
  let offset = 0;
  for (let i = 0; i < items.length; i++) {
    const h = getRowHeight(heights, items[i].id, defaultHeight);
    if (offset + h > scrollTop + 1 || i === items.length - 1) {
      return {
        id: items[i].id,
        viewportOffset: offset - scrollTop,
      };
    }
    offset += h;
  }
  return null;
}

function findRenderedAnchorElement(
  container: HTMLDivElement,
  anchorId: string
): HTMLElement | null {
  const elements = container.querySelectorAll<HTMLElement>("[data-event-id]");
  for (let i = 0; i < elements.length; i++) {
    if (elements[i].getAttribute("data-event-id") === anchorId) {
      return elements[i];
    }
  }
  return null;
}

function captureAnchor(
  container: HTMLDivElement,
  items: DebugEvent[],
  heights: Map<string, number>,
  defaultHeight: number
): ScrollAnchor | null {
  const containerRect = container.getBoundingClientRect();
  if (containerRect.height > 0) {
    const elements = container.querySelectorAll<HTMLElement>("[data-event-id]");
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      const rect = el.getBoundingClientRect();
      if (rect.height > 0 && rect.bottom > containerRect.top + 1) {
        const id = el.getAttribute("data-event-id");
        if (id) {
          return {
            id,
            viewportOffset: rect.top - containerRect.top,
          };
        }
      }
    }
  }

  return captureVirtualAnchorAtScroll(
    items,
    heights,
    defaultHeight,
    container.scrollTop
  );
}

export function useVirtualTimeline({
  items,
  defaultHeight = DEFAULT_ROW_HEIGHT,
  overscan = OVERSCAN_COUNT,
}: UseVirtualTimelineOptions): UseVirtualTimelineResult {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const heightsRef = useRef<Map<string, number>>(new Map());
  const itemsRef = useRef<DebugEvent[]>(items);

  const prevItemsRef = useRef<DebugEvent[]>(items);
  const prevFirstIdRef = useRef<string | null>(items[0]?.id || null);
  const anchorRef = useRef<ScrollAnchor | null>(null);
  const programmaticScrollRef = useRef<{ target: number; expiresAt: number } | null>(null);

  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);
  const [measuredHeights, setMeasuredHeights] = useState<Map<string, number>>(
    () => new Map()
  );
  const [newEventsCount, setNewEventsCount] = useState(0);
  const [isScrolledAway, setIsScrolledAway] = useState(false);

  // Clean up cached heights on unmount
  useEffect(() => {
    const heights = heightsRef.current;
    return () => {
      heights.clear();
    };
  }, []);

  // ResizeObserver on the container to accurately track viewport height
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver((entries) => {
        for (const entry of entries) {
          if (entry.contentRect.height > 0) {
            setViewportHeight(entry.contentRect.height);
          }
        }
      });
      ro.observe(el);
      return () => ro.disconnect();
    }

    const initialHeight = el.clientHeight || 600;
    const handle = scheduleDeferred(() => setViewportHeight(initialHeight));
    return handle.cancel;
  }, []);

  // Synchronously anchor scroll position before browser paint when items prepend,
  // filter changes, clear happens, rows expand/collapse/wrap, or container resizes.
  useLayoutEffect(() => {
    itemsRef.current = items;
    const container = containerRef.current;
    const prevItems = prevItemsRef.current;
    const itemsChanged = prevItems !== items;
    const prevFirstId = prevFirstIdRef.current;
    const currentFirstId = items[0]?.id || null;

    if (itemsChanged) {
      if (items.length === 0) {
        heightsRef.current.clear();
      } else {
        const validIds = new Set<string>();
        for (let i = 0; i < items.length; i++) {
          validIds.add(items[i].id);
        }
        for (const key of heightsRef.current.keys()) {
          if (!validIds.has(key)) {
            heightsRef.current.delete(key);
          }
        }
      }
    }

    if (items.length === 0) {
      anchorRef.current = null;
      programmaticScrollRef.current = null;
      if (container && container.scrollTop !== 0) {
        container.scrollTop = 0;
      }
      prevItemsRef.current = items;
      prevFirstIdRef.current = null;
      const handle = scheduleDeferred(() => {
        setScrollTop((prev) => (prev === 0 ? prev : 0));
        setIsScrolledAway((prev) => (prev ? false : prev));
        setNewEventsCount((prev) => (prev === 0 ? prev : 0));
      });
      return handle.cancel;
    }

    let prependedCount = 0;
    let prevFirstFound = false;
    if (itemsChanged && prevFirstId) {
      if (currentFirstId === prevFirstId) {
        prevFirstFound = true;
      } else {
        for (let i = 0; i < items.length; i++) {
          if (items[i].id === prevFirstId) {
            prependedCount = i;
            prevFirstFound = true;
            break;
          }
        }
      }
    }

    if (container) {
      const currentDomScroll = container.scrollTop;

      if (currentDomScroll <= SCROLL_AWAY_THRESHOLD && !anchorRef.current) {
        if (currentDomScroll !== 0 && itemsChanged && prependedCount > 0) {
          container.scrollTop = 0;
          programmaticScrollRef.current = {
            target: 0,
            expiresAt: performance.now() + 80,
          };
        }
        setScrollTop((prev) => (prev === container.scrollTop ? prev : container.scrollTop));
        setNewEventsCount((prev) => (prev === 0 ? prev : 0));
        setIsScrolledAway((prev) => (prev ? false : prev));
      } else {
        // User is scrolled away from top: resolve or initialize reading anchor
        if (!anchorRef.current) {
          anchorRef.current =
            itemsChanged && prevItems.length > 0
              ? captureVirtualAnchorAtScroll(
                  prevItems,
                  heightsRef.current,
                  defaultHeight,
                  currentDomScroll
                )
              : captureAnchor(container, items, heightsRef.current, defaultHeight);
        }

        if (itemsChanged && prependedCount > 0) {
          setNewEventsCount((prev) => prev + prependedCount);
        }

        const anchor = anchorRef.current;
        const anchorIndex = anchor
          ? items.findIndex((item) => item.id === anchor.id)
          : -1;

        if (anchor && anchorIndex !== -1) {
          const containerRect = container.getBoundingClientRect();
          const anchorEl =
            containerRect.height > 0
              ? findRenderedAnchorElement(container, anchor.id)
              : null;
          const anchorElRect = anchorEl ? anchorEl.getBoundingClientRect() : null;

          let delta = 0;
          if (anchorElRect && anchorElRect.height > 0 && containerRect.height > 0) {
            const currentViewportOffset = anchorElRect.top - containerRect.top;
            delta = currentViewportOffset - anchor.viewportOffset;
          } else {
            const targetOffset = computeOffsetAtIndex(
              items,
              anchorIndex,
              heightsRef.current,
              defaultHeight
            );
            const desiredTop = Math.max(0, targetOffset - anchor.viewportOffset);
            delta = desiredTop - currentDomScroll;
          }

          if (Math.abs(delta) > 0.4) {
            const beforeTop = container.scrollTop;
            const nextTop = Math.max(0, beforeTop + delta);
            container.scrollTop = nextTop;
            const settledTop = container.scrollTop;
            if (Math.abs(settledTop - beforeTop) > 0.25) {
              programmaticScrollRef.current = {
                target: settledTop,
                expiresAt: performance.now() + 80,
              };
              setScrollTop((prev) =>
                Math.abs(prev - settledTop) > 0.25 ? settledTop : prev
              );
            }
          }
        } else if (itemsChanged) {
          if (prependedCount > 0 && prevFirstFound) {
            // Anchor itself was evicted at the tail by the 500-event cap while prepends arrived
            let addedHeight = 0;
            for (let i = 0; i < prependedCount; i++) {
              addedHeight += getRowHeight(
                heightsRef.current,
                items[i].id,
                defaultHeight
              );
            }
            const total = computeTotalHeight(items, heightsRef.current, defaultHeight);
            const maxScroll = Math.max(0, total - (container.clientHeight || viewportHeight));
            const nextTop = Math.min(maxScroll, Math.max(0, currentDomScroll + addedHeight));
            container.scrollTop = nextTop;
            const settledTop = container.scrollTop;
            programmaticScrollRef.current = {
              target: settledTop,
              expiresAt: performance.now() + 80,
            };
            setScrollTop((prev) =>
              Math.abs(prev - settledTop) > 0.25 ? settledTop : prev
            );
            anchorRef.current = captureVirtualAnchorAtScroll(
              items,
              heightsRef.current,
              defaultHeight,
              settledTop
            );
          } else {
            // Anchor disappeared due to filter/search change or full replacement
            anchorRef.current = null;
            programmaticScrollRef.current = null;
            container.scrollTop = 0;
            setScrollTop((prev) => (prev === 0 ? prev : 0));
            setIsScrolledAway((prev) => (prev ? false : prev));
            setNewEventsCount((prev) => (prev === 0 ? prev : 0));
          }
        }
      }
    }

    prevItemsRef.current = items;
    prevFirstIdRef.current = currentFirstId;
  }, [items, measuredHeights, viewportHeight, defaultHeight]);

  const handleMeasure = useCallback((id: string, height: number) => {
    if (height <= 0) return;
    const existing = heightsRef.current.get(id);
    if (existing === undefined || Math.abs(existing - height) > 0.25) {
      heightsRef.current.set(id, height);
      setMeasuredHeights(new Map(heightsRef.current));
    }
  }, []);

  const handleScroll = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;

    const currentScrollTop = el.scrollTop;
    const prog = programmaticScrollRef.current;
    const isProgrammatic =
      prog !== null &&
      performance.now() <= prog.expiresAt &&
      Math.abs(currentScrollTop - prog.target) <= 2;

    setScrollTop(currentScrollTop);

    const scrolled = currentScrollTop > SCROLL_AWAY_THRESHOLD;
    setIsScrolledAway(scrolled);

    if (!scrolled) {
      anchorRef.current = null;
      setNewEventsCount(0);
      return;
    }

    if (!isProgrammatic) {
      anchorRef.current = captureAnchor(
        el,
        itemsRef.current,
        heightsRef.current,
        defaultHeight
      );
    }
  }, [defaultHeight]);

  const scrollToTop = useCallback(() => {
    const el = containerRef.current;
    anchorRef.current = null;
    if (el) {
      el.scrollTo({ top: 0, behavior: "smooth" });
      setNewEventsCount(0);
    }
  }, []);

  // Compute item offsets and visible window
  const { visibleItems, topSpacerHeight, bottomSpacerHeight, totalHeight } =
    useMemo(() => {
      const count = items.length;
      if (count === 0) {
        return {
          visibleItems: [],
          topSpacerHeight: 0,
          bottomSpacerHeight: 0,
          totalHeight: 0,
        };
      }

      // Calculate prefix offsets
      const offsets = new Array<number>(count);
      let runningOffset = 0;
      for (let i = 0; i < count; i++) {
        offsets[i] = runningOffset;
        runningOffset += measuredHeights.get(items[i].id) || defaultHeight;
      }
      const total = runningOffset;

      // Calculate visible window
      const minVisibleTop = Math.max(0, scrollTop - overscan * defaultHeight);
      const maxVisibleBottom = scrollTop + viewportHeight + overscan * defaultHeight;

      let startIndex = 0;
      let endIndex = count - 1;

      // Binary search for startIndex
      let low = 0;
      let high = count - 1;
      while (low <= high) {
        const mid = (low + high) >> 1;
        const itemBottom =
          offsets[mid] +
          (measuredHeights.get(items[mid].id) || defaultHeight);
        if (itemBottom >= minVisibleTop) {
          startIndex = mid;
          high = mid - 1;
        } else {
          low = mid + 1;
        }
      }

      // Binary search for endIndex
      low = startIndex;
      high = count - 1;
      while (low <= high) {
        const mid = (low + high) >> 1;
        if (offsets[mid] <= maxVisibleBottom) {
          endIndex = mid;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }

      const topSpacer = offsets[startIndex];
      const lastItemHeight =
        measuredHeights.get(items[endIndex].id) || defaultHeight;
      const bottomSpacer = Math.max(0, total - (offsets[endIndex] + lastItemHeight));

      const slice: { event: DebugEvent; index: number }[] = [];
      for (let i = startIndex; i <= endIndex; i++) {
        slice.push({ event: items[i], index: i });
      }

      return {
        visibleItems: slice,
        topSpacerHeight: topSpacer,
        bottomSpacerHeight: bottomSpacer,
        totalHeight: total,
      };
    }, [items, scrollTop, viewportHeight, defaultHeight, overscan, measuredHeights]);

  return {
    containerRef,
    visibleItems,
    topSpacerHeight,
    bottomSpacerHeight,
    totalHeight,
    newEventsCount: items.length === 0 ? 0 : newEventsCount,
    isScrolledAway: items.length === 0 ? false : isScrolledAway,
    scrollToTop,
    handleMeasure,
    handleScroll,
  };
}
