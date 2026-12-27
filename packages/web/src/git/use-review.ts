import { useWorkspaceChanges } from "../lib/use-workspace-refresh";
import { selectReviewFile, type DiffLocation } from "../workspace/pages";
import {
  isLiveDiff,
  showReviewFile,
  type ReviewBody,
  type ReviewSection,
  type ReviewSnapshot,
} from "./review";
import {
  checkReview,
  followsComparison,
  reviewReadOptions,
  type ReviewReadOptions,
} from "./review-reader";
import { useRepoRead, type RepoReadPrerequisite } from "./use-repos";

type ShowBody = (section: ReviewSection, index: number) => boolean;

interface ReviewState {
  error?: unknown;
  busy: boolean;
  update(requestedFile?: DiffLocation): void;
  jumpTo(file: DiffLocation): void;
  receive(section: ReviewSection, body: ReviewBody): void;
  releaseOutside(showBody: ShowBody): void;
}

export function useReview(
  options: ReviewReadOptions & { discovery: RepoReadPrerequisite },
): ReviewState {
  const { page, repo, active, discovery, onReplace } = options;
  const { repoId } = repo;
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

  const reader = useRepoRead(repoId, discovery, reviewReadOptions(options));

  const observing: boolean =
    active &&
    !!review &&
    !review.changed &&
    !pending &&
    (isLiveDiff(comparison) || followsComparison(comparison));

  const observer = useRepoRead(repoId, discovery, {
    enabled: observing,
    dependencies: [review?.list],
    read: async ({ signal }) => review && checkReview(repo, comparison, review, signal),
    receive(changed) {
      if (changed) {
        changeReview((current) => ({ ...current, changed: true }));
      }
    },
  });

  useWorkspaceChanges({ ...repo, active: observing, handle: observer.handle });

  return {
    error: reader.error ?? observer.error,
    busy: pending || reader.busy,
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
