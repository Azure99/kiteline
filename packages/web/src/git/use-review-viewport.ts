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
  recordPosition(section: ReviewSection, block: HTMLElement): void;
  anchorSelection(selection: Selection): void;
  restoreScrollAndRecordPosition(): void;
} {
  const scroll = useRef<HTMLDivElement>(null);
  const [heights] = useState(() => new Map<string, number>());
  const lastHeight = useRef(0);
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

  function recordPosition(
    section: ReviewSection | undefined,
    block: HTMLElement | undefined,
  ): void {
    const viewport = scroll.current;
    const file: DiffLocation | undefined = section && fileLocation(section.file);

    if (!viewport || !file || !block) {
      return;
    }

    const distance: number =
      viewport.getBoundingClientRect().top - block.getBoundingClientRect().top;

    // Changing the position object would turn a measurement into a scroll command.
    page.position.file = file;
    page.position.offset = Math.abs(distance) < minVisiblePixels ? 0 : distance;
  }

  function restoreScroll(
    viewport: HTMLElement,
    block: HTMLElement | undefined,
    current: number,
  ): void {
    const position = page.position;

    if (block && position.file) {
      if (position.offset > 0) {
        const placeholder: HTMLElement | null = block.querySelector("[data-review-loading]");
        const last: boolean = current === sections.length - 1;
        const requiredHeight: number = position.offset + (last ? viewport.clientHeight : 0);

        // Only the last file needs room for the viewport below the saved position.
        if (placeholder && placeholder.offsetHeight < requiredHeight) {
          placeholder.style.minHeight = `${requiredHeight}px`;
        }
      }

      const bounds: DOMRect = block.getBoundingClientRect();
      let offset: number = position.offset;
      const previousHeight: number | undefined = heights.get(locationKey(position.file));

      if (offset > 0 && (previousHeight === undefined || bounds.height < previousHeight)) {
        const lines = block.querySelectorAll(".diff-line");
        const lastLine: Element | undefined = lines[lines.length - 1];

        if (lastLine) {
          const headerHeight: number = block.querySelector("header")?.offsetHeight ?? 0;
          const lastTop: number = lastLine.getBoundingClientRect().top - bounds.top;

          offset = Math.min(offset, Math.max(0, lastTop - headerHeight));
        } else if (offset >= bounds.height) {
          offset = 0;
        }
      }

      const distance: number = bounds.top - viewport.getBoundingClientRect().top + offset;

      if (Math.abs(distance) >= minVisiblePixels) {
        viewport.scrollTop += distance;
      }
    }

    if (viewport.clientHeight !== lastHeight.current) {
      lastHeight.current = viewport.clientHeight;
      const editor: Element | null = viewport.querySelector("textarea:focus");

      editor?.parentElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  function dismissMissingFileNotice(): void {
    if (page.update?.status === "missing") {
      onReplace(page.id, (current) =>
        current.update === page.update ? { ...current, update: undefined } : current,
      );
    }
  }

  function syncScrollAndRecordPosition(intent: "restore" | "scroll"): void {
    const viewport = scroll.current;

    if (!viewport || !viewport.clientHeight) {
      return;
    }

    const blocks = viewport.querySelectorAll<HTMLElement>("[data-review-file]");
    const file: DiffLocation | undefined = page.position.file;
    const current: number = file ? reviewFileIndex(sections, file) : -1;

    if (intent === "restore") {
      restoreScroll(viewport, blocks[current], current);
    }

    const top: number = viewport.getBoundingClientRect().top;
    const bottom: number = top + viewport.clientHeight;
    let first: number = 0;
    let last: number = 0;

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

    if (intent === "scroll" && first !== visible.first) {
      dismissMissingFileNotice();
    }

    const reading: number = current >= first && current <= last ? current : first;

    recordPosition(sections[reading], blocks[reading]);
  }

  const restoreScrollAndRecordPosition = useEffectEvent(() =>
    syncScrollAndRecordPosition("restore"),
  );

  const onScroll = useEffectEvent(() => syncScrollAndRecordPosition("scroll"));

  useLayoutEffect(() => {
    restoreScrollAndRecordPosition();
  }, [sections, page.position]);

  useLayoutEffect(() => {
    const viewport = scroll.current;

    if (!viewport) {
      return;
    }

    const observer = new ResizeObserver(() => restoreScrollAndRecordPosition());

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

  return {
    scroll,
    visible,
    heights,
    recordPosition,
    anchorSelection(selection) {
      const blocks = scroll.current?.querySelectorAll<HTMLElement>("[data-review-file]") ?? [];

      // A drag from the footer or a different pane has no file at its starting point.
      for (const node of [selection.anchorNode, selection.focusNode]) {
        for (const [index, block] of blocks.entries()) {
          if (block.contains(node)) {
            recordPosition(sections[index], block);

            return;
          }
        }
      }
    },
    restoreScrollAndRecordPosition: () => syncScrollAndRecordPosition("restore"),
  };
}
