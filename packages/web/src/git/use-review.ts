import { useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { isPointerClick } from "../lib/activation";
import { useWorkspaceChanges } from "../lib/use-workspace-refresh";
import { selectReviewFile, type DiffLocation, type DiffPage } from "../workspace/pages";
import {
  isLiveDiff,
  showReviewFile,
  type ReviewBody,
  type ReviewSection,
  type ReviewSnapshot,
} from "./review";
import {
  followsComparison,
  reviewReadOptions,
  sameReviewRequest,
  type ReviewReadOptions,
} from "./review-reader";
import { useRepoRead, type RepoReadPrerequisite } from "./use-repos";

type ShowBody = (section: ReviewSection, index: number) => boolean;

interface ReviewState {
  error?: unknown;
  busy: boolean;
  following: boolean;
  update(requestedFile?: DiffLocation): void;
  jumpTo(file: DiffLocation): void;
  receive(section: ReviewSection, body: ReviewBody): void;
  releaseOutside(showBody: ShowBody): void;
}

export function useReview(
  options: Omit<ReviewReadOptions, "observe"> & {
    discovery: RepoReadPrerequisite;
    reading: boolean;
  },
): ReviewState {
  const { page, repo, active, discovery, onReplace, visible, prepare } = options;
  const { review, target: comparison } = page;
  const pending: boolean = page.update?.status === "pending";

  function changeReview(change: (review: ReviewSnapshot) => ReviewSnapshot): void {
    onReplace(page.id, (current) => {
      if (!current.review || current.review.list !== review?.list) {
        return current;
      }

      const next: ReviewSnapshot = change(current.review);

      return next === current.review ? current : { ...current, review: next };
    });
  }

  const uncommitted: boolean = comparison.side === "worktree" || comparison.side === "staged";
  const canCheck: boolean = active && !pending && page.update?.status !== "failed";
  const following: boolean = canCheck && uncommitted && !options.reading && !page.comment;
  const live: boolean = isLiveDiff(comparison) || followsComparison(comparison);
  const observing: boolean = canCheck && live && !!review && (!review.changed || following);
  const latest = useRef({ page, following, visible, prepare });

  useLayoutEffect(() => {
    latest.current = { page, following, visible, prepare };
  }, [page, following, visible, prepare]);

  function applyObservationAndCatchUp(id: string, change: (current: DiffPage) => DiffPage): void {
    // A queued workspace check starts as soon as this read returns. It needs the new list.
    flushSync(() => onReplace(id, change));

    if (!review?.changed || !latest.current.following) {
      return;
    }

    // A newly visible body can keep the old list on screen even after a successful read.
    if (sameReviewRequest(page, latest.current.page)) {
      handle.queueRefresh();
    }
  }

  const request: ReturnType<typeof reviewReadOptions> = reviewReadOptions({
    ...options,
    observe: observing ? () => latest.current : undefined,
    onReplace: observing ? applyObservationAndCatchUp : onReplace,
  });

  const { busy, error, handle } = useRepoRead(repo.repoId, discovery, request);
  const previousChange = useRef(review?.changed);
  const unchecked = useRef<ReviewSection[]>([]);

  function queueRefresh(): void {
    // A workspace change can precede the first response for a visible working file.
    if (page.target.side === "worktree" && review) {
      const sections: ReviewSection[] = review.sections.slice(visible.first, visible.last + 1);

      unchecked.current = sections.filter((section) => !section.shown && !section.issue);
    }

    handle.queueRefresh();
  }

  // File watches already poll. Start uncommitted reads ahead of the debounced Git panels.
  useWorkspaceChanges({
    ...repo,
    active: observing,
    debounce: uncommitted ? 0 : undefined,
    handle: { queueRefresh },
  });

  useLayoutEffect(() => {
    // Input can return to the terminal before a pending check finds a change.
    const newlyChanged: boolean = !!review?.changed && !previousChange.current;

    previousChange.current = review?.changed;
    if (!observing || !review) {
      unchecked.current = [];

      return;
    }

    const outstanding: ReviewSection[] = unchecked.current;

    unchecked.current = outstanding.filter((section) => review.sections.includes(section));
    if (newlyChanged || unchecked.current.length < outstanding.length) {
      handle.queueRefresh();
    }
  }, [handle, review, observing]);

  return {
    error,
    busy: pending || (!review && busy),
    following,
    update(requestedFile) {
      onReplace(page.id, (current) => {
        if (current.update?.status === "pending") {
          return current;
        }

        return { ...current, update: { status: "pending", requestedFile } };
      });
    },
    jumpTo(file) {
      onReplace(page.id, (current) => selectReviewFile(current, file));
    },
    receive(section, body) {
      changeReview((current) => showReviewFile(current, section.file, body));
    },
    releaseOutside(showBody) {
      changeReview((current) => releaseOffscreen(current, showBody));
    },
  };
}

// Review menus and dialogs rendered in a portal also need this class to stay paused.
function inReview(target: EventTarget | null): boolean {
  const element: EventTarget | null = target instanceof Text ? target.parentElement : target;

  return element instanceof Element && !!element.closest(".review-surface");
}

const modifierKeys: string[] = ["Shift", "Control", "Alt", "Meta"];

function keepsFollowState(event: KeyboardEvent): boolean {
  return event.ctrlKey || event.metaKey || modifierKeys.includes(event.key);
}

export function useReviewInput({
  displayed,
  anchorSelection,
}: {
  displayed: boolean;
  anchorSelection(selection: Selection): void;
}): boolean {
  const recordSelection = useEffectEvent(anchorSelection);
  const [reading, setReading] = useState(false);

  const recordInput = useEffectEvent((inside: boolean): void => {
    if (inside && !reading) {
      // Pause before an in-flight response can overtake a batched wheel event.
      flushSync(() => setReading(true));
    } else {
      setReading(inside);
    }
  });

  useLayoutEffect(() => {
    if (!displayed) {
      return;
    }

    let lastRange: Range | undefined;
    let pressedInReview: boolean = false;

    function endDrag(): void {
      pressedInReview = false;
    }

    function handleInput(event: Event): void {
      const { type, target } = event;

      // A wheel can target another pane while the drag is still in progress.
      if (type === "pointerdown" && event instanceof PointerEvent) {
        pressedInReview = event.button === 0 && inReview(target);
      } else if (pressedInReview && type !== "selectionchange") {
        return;
      }

      // The click after a drag can land on a common ancestor outside the review.
      if (type === "click" && event instanceof MouseEvent && isPointerClick(event)) {
        return;
      }

      if (event instanceof KeyboardEvent && keepsFollowState(event)) {
        return;
      }

      const selection: Selection | null = window.getSelection();
      const range: Range | undefined = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
      const newRange: boolean = range !== lastRange;

      lastRange = range;

      if (type !== "selectionchange") {
        recordInput(inReview(target));
      } else if (selection && !selection.isCollapsed && newRange) {
        // Replacing selected rows moves the existing range. Only a new selection is input.
        const inside: boolean = inReview(selection.anchorNode) || inReview(selection.focusNode);

        if (inside) {
          recordSelection(selection);
        }

        recordInput(pressedInReview || inside);
      }
    }

    const listeners = new AbortController();
    const options = { capture: true, passive: true, signal: listeners.signal };

    setReading(false);
    document.addEventListener("pointerdown", handleInput, options);
    document.addEventListener("pointerup", endDrag, options);
    document.addEventListener("pointercancel", endDrag, options);
    // Safari can finish a native drag without sending either pointer event.
    document.addEventListener("dragend", endDrag, options);
    window.addEventListener("blur", endDrag, { signal: listeners.signal });
    document.addEventListener("click", handleInput, options);
    document.addEventListener("keydown", handleInput, options);
    // A scroll event also fires when restoring the viewport after an update.
    document.addEventListener("wheel", handleInput, options);
    document.addEventListener("selectionchange", handleInput, options);
    document.addEventListener("visibilitychange", handleInput, options);

    return () => listeners.abort();
  }, [displayed]);

  return reading;
}

function releaseOffscreen(review: ReviewSnapshot, showBody: ShowBody): ReviewSnapshot {
  let released: boolean = false;

  const sections: ReviewSection[] = review.sections.map((section, index) => {
    if ((!section.shown && !section.issue) || showBody(section, index)) {
      return section;
    }

    released = true;

    return { key: section.key, file: section.file, previousVersion: section.shown?.version };
  });

  return released ? { ...review, sections } : review;
}
