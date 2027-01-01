import type { GitDiff, GitDiffFile, GitDiffFiles, GitDiffSource } from "@kiteline/shared/protocol";
import type { FileData } from "react-diff-view";
import type { DiffLocation, DiffTarget } from "../workspace/pages";
import type { InlineHunk } from "./inline-diff";

export interface ReviewSnapshot {
  list: GitDiffFiles;
  sections: ReviewSection[];
  changed: boolean;
  becameEmpty?: boolean;
}

export interface ReviewPatch extends GitDiff {
  alignment?: { files: FileData[]; result: InlineHunk[][] | "unavailable" };
}

export type ReviewBody =
  | { shown: ReviewPatch; issue?: never }
  | { issue: "changed" | "unsupported"; shown?: never };

export interface ReviewSection {
  key: string;
  file: GitDiffFile;
  shown?: ReviewPatch;
  issue?: ReviewBody["issue"];
  previousVersion?: string;
}

export function diffSource(target: DiffTarget): GitDiffSource {
  switch (target.side) {
    case "commit":
      return { side: target.side, commitOid: target.commitOid, parentOid: target.parentOid };
    case "compare":
      return { side: target.side, baseOid: target.baseOid, tipOid: target.tipOid };
    default:
      return { side: target.side };
  }
}

export function isLiveDiff(source: GitDiffSource): boolean {
  if (source.side === "compare") {
    return !source.tipOid;
  }

  return source.side !== "commit";
}

export function fileLocation(file: GitDiffFile): DiffLocation | undefined {
  if (file.path !== undefined) {
    return { path: file.path, status: file.status };
  }
}

export function locationKey(location: DiffLocation): string {
  return location.status === "?" ? `untracked:${location.path}` : `tracked:${location.path}`;
}

export function sameReviewFile(file: GitDiffFile, location: DiffLocation): boolean {
  if (file.path !== location.path) {
    return false;
  }

  // Removing a path from the index alone does not replace the working file.
  // A deletion and a new file at that path are separate changes.
  if (file.status === "D" || location.status === "D") {
    const otherStatus: string = file.status === "D" ? location.status : file.status;

    return !["?", "A", "C", "R"].includes(otherStatus);
  }

  return true;
}

export function reviewFileIndex(sections: ReviewSection[], location: DiffLocation): number {
  return sections.findIndex((section) => sameReviewFile(section.file, location));
}

export function reviewSnapshot(list: GitDiffFiles): ReviewSnapshot {
  const sections: ReviewSection[] = list.files.map((file) => {
    const location = fileLocation(file);

    const key: string = location
      ? locationKey(location)
      : `invalid:${file.status}:${file.pathError}`;

    return { file, key };
  });

  return { list, sections, changed: false };
}

export function locateAfterUpdate(
  previous: ReviewSnapshot,
  next: ReviewSnapshot,
  current?: DiffLocation,
): ReviewSection | undefined {
  if (!current) {
    return next.sections[0];
  }

  const index: number = reviewFileIndex(previous.sections, current);
  const remainingPaths = new Set(next.sections.map((section) => section.file.path));

  for (const section of previous.sections.slice(Math.max(index, 0))) {
    const file = fileLocation(section.file);

    if (!file || !remainingPaths.has(file.path)) {
      continue;
    }

    const match = next.sections[reviewFileIndex(next.sections, file)];

    if (match) {
      return match;
    }
  }

  return next.sections.at(-1);
}

export function showReviewFile(
  review: ReviewSnapshot,
  file: GitDiffFile,
  body: ReviewBody,
): ReviewSnapshot {
  const section = review.sections.find((item) => item.file === file);

  if (!section || section.shown) {
    return review;
  }

  let changed: boolean = review.changed || body.issue === "changed";

  if (section.previousVersion !== undefined) {
    changed ||= section.previousVersion !== body.shown?.version;
  }

  return {
    ...review,
    changed,
    sections: review.sections.map((item) =>
      item === section ? { key: item.key, file, ...body } : item,
    ),
  };
}

export function revisionAt(
  target: GitDiffSource,
  file: GitDiffFile,
  side: "old" | "new",
): { commitOid: string; path: string } | undefined {
  if (!file.path) {
    return;
  }

  let commitOid: string | undefined;

  if (target.side === "commit") {
    commitOid = side === "old" ? target.parentOid : target.commitOid;
  } else if (target.side === "compare") {
    commitOid = side === "old" ? target.baseOid : target.tipOid;
  }

  if (commitOid) {
    return { commitOid, path: side === "old" ? (file.oldPath ?? file.path) : file.path };
  }
}
