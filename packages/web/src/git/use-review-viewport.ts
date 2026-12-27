import { useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { GitDiffFiles } from "@kiteline/shared/protocol";
import type { DiffLocation, DiffPage, ReplaceReview } from "../workspace/pages";
import { fileLocation, locationKey, reviewFileIndex, type ReviewSection } from "./review";

const minVisiblePixels = 1;

interface VisibleSections {
  first: number;
  last: number;
  estimated?: true;
}

export function useReviewViewport(
  page: DiffPage,
  sections: ReviewSection[],
  onReplace: ReplaceReview,
): {
  scroll: RefObject<HTMLDivElement | null>;
  visible: VisibleSections;
  heights: Map<string, number>;
} {
  const scroll = useRef<HTMLDivElement>(null);
  const [heights] = useState(() => new Map<string, number>());
  const list = page.review?.list;
  const [measured, setMeasured] = useState<VisibleSections & { list?: GitDiffFiles }>();
  let visible: VisibleSections;

  if (measured && measured.list === list) {
    visible = measured;
  } else {
    // Only the destination is known before measuring a new list. Reusing the old
    // indices could evict its freshly read patch when the list shrinks.
    const file = page.position.file;
    const index: number = file ? reviewFileIndex(sections, file) : 0;
    const first = Math.max(0, index);

    visible = { first, last: first, estimated: true };
  }

  const lastHeight = useRef(0);

  function measure(intent: "resize" | "scroll"): void {
    const viewport = scroll.current;

    if (!viewport || !viewport.clientHeight) {
      return;
    }

    const blocks = viewport.querySelectorAll<HTMLElement>("[data-review-file]");
    const top = viewport.getBoundingClientRect().top;
    const position = page.position;
    const positionKey = position.file && locationKey(position.file);

    if (intent === "resize" && position.file) {
      const index: number = reviewFileIndex(sections, position.file);
      const block = blocks[index];

      if (block) {
        if (position.offset > 0) {
          const placeholder = block.querySelector<HTMLElement>("[data-review-loading]");
          const requiredHeight = position.offset + viewport.clientHeight;

          // At the end of the list the placeholder must also fit the viewport.
          if (placeholder && placeholder.offsetHeight < requiredHeight) {
            placeholder.style.minHeight = `${requiredHeight}px`;
          }
        }

        const bounds = block.getBoundingClientRect();
        let offset: number = position.offset;

        // Clamp a shorter patch on replacement only. Scrolling must still reach the next file.
        const previousHeight: number | undefined = positionKey
          ? heights.get(positionKey)
          : undefined;

        if (visible.estimated && offset > 0 && bounds.height !== previousHeight) {
          const lastLine: Element | undefined = Array.from(block.querySelectorAll(".diff-line")).at(
            -1,
          );

          if (lastLine) {
            const headerHeight: number = block.querySelector("header")?.offsetHeight ?? 0;
            const lastTop: number = lastLine.getBoundingClientRect().top - bounds.top;

            offset = Math.min(offset, Math.max(0, lastTop - headerHeight));
          } else if (offset >= bounds.height) {
            offset = 0;
          }
        }

        const distance: number = bounds.top - top + offset;

        if (Math.abs(distance) >= minVisiblePixels) {
          viewport.scrollTop += distance;
        }
      }
    }

    if (intent === "resize" && viewport.clientHeight !== lastHeight.current) {
      lastHeight.current = viewport.clientHeight;
      const editor = viewport.querySelector("textarea:focus");

      editor?.parentElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }

    let first = 0;
    let last = 0;
    let visiblePosition: number | undefined;
    const bottom = top + viewport.clientHeight;

    for (const [index, block] of blocks.entries()) {
      const bounds = block.getBoundingClientRect();

      // A jump can leave a fraction of the previous file at the top after scroll rounding.
      if (bounds.bottom - top < minVisiblePixels) {
        first = index + 1;
      } else if (bounds.top >= bottom) {
        break;
      } else {
        last = index;
        const section = sections[index];

        if (section?.key === positionKey) {
          visiblePosition = index;
        }

        if (section && page.comment?.sectionKey !== section.key) {
          heights.set(section.key, bounds.height);
        }
      }
    }

    setMeasured((previous) => {
      if (
        previous &&
        previous.list === list &&
        previous.first === first &&
        previous.last === last
      ) {
        return previous;
      }

      return { list, first, last };
    });

    if (intent === "scroll" && first !== visible.first && page.update?.status === "missing") {
      onReplace(page.id, (current) =>
        current.update === page.update ? { ...current, update: undefined } : current,
      );
    }

    // Keep the visible file anchored until the placeholder above it has its real height.
    const anchorIndex = sections[first]?.shown ? first : (visiblePosition ?? first);
    const anchor = sections[anchorIndex];
    const block = blocks[anchorIndex];

    if (anchor && block) {
      const distance: number = top - block.getBoundingClientRect().top;
      const offset: number = Math.abs(distance) < minVisiblePixels ? 0 : distance;

      const file: DiffLocation | undefined = fileLocation(anchor.file);

      if (!file || (positionKey === anchor.key && position.offset === offset)) {
        return;
      }

      // Keep this position object even when dismissing a notice. A new one
      // would turn a previous frame into a new scroll command.
      position.file = file;
      position.offset = offset;
    }
  }

  const resize = useEffectEvent(() => measure("resize"));
  const onScroll = useEffectEvent(() => measure("scroll"));

  useLayoutEffect(() => {
    resize();
  }, [list, page.position]);

  useLayoutEffect(() => {
    const viewport = scroll.current;

    if (!viewport) {
      return;
    }

    const observer = new ResizeObserver(() => resize());

    observer.observe(viewport);
    for (const child of viewport.children) {
      observer.observe(child);
    }

    const listener = (): void => onScroll();

    viewport.addEventListener("scroll", listener, { passive: true });

    return () => {
      viewport.removeEventListener("scroll", listener);
      observer.disconnect();
    };
  }, [list]);

  return { scroll, visible, heights };
}
