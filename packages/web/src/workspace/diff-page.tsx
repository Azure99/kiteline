import { navigationShortcut, type CodeNavigationRequest } from "../files/code-navigation";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useEffectEvent,
  type KeyboardEvent,
  type MouseEvent,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { EditorState } from "@codemirror/state";
import { useTranslation } from "react-i18next";
import { ChevronLeft, ChevronRight, Columns2, RefreshCw, Rows2 } from "lucide-react";
import type { Device, GitDiffFiles, Repo } from "@kiteline/shared/protocol";
import { useDeviceDisplayStates } from "../devices/use-device-connection-status";
import { IconButton } from "../components/icon-button";
import { Button } from "../components/ui/button";
import { ErrorNotice } from "../components/error-notice";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../components/ui/menu";
import { useDrafts, type DraftStore } from "../files/drafts";
import { childPath } from "../files/paths";
import type { GitTarget } from "../git/actions";
import { useDiffComments } from "../git/diff-comment";
import { diffRenderLines, prepareSplitPatch } from "../git/diff-view";
import { branchName, diffSourceLabel, shortOidLength } from "../git/diff-source-label";
import { hasUnsavedDraft } from "../git/drafts";
import { diffSource, fileLocation, type ReviewSection } from "../git/review";
import { useReview, useReviewInput } from "../git/use-review";
import { ReviewFile, type ReviewFileActions } from "../git/review-file";
import { gitStatusColor } from "../git/status-label";
import { useReviewViewport } from "../git/use-review-viewport";
import { useRepoRead, type WorkspaceGitView } from "../git/use-repos";
import { isPointerClick } from "../lib/activation";
import { errorMessage, rpc } from "../lib/api";
import { useCanHover } from "../lib/use-can-hover";
import { useMobile } from "../lib/use-mobile";
import { useComposeDrafts } from "../terminal/compose";
import { ReviewDraft, reviewFeedbackDuration } from "./review-draft";
import type { ActiveDiff, DiffLocation, DiffPage, DiffTarget, ReplaceReview } from "./pages";
import type { useWorkPages } from "./use-work-pages";

interface DiffPageProps {
  page: DiffPage;
  device: Device;
  workspaceId: string;
  onReplace: ReplaceReview;
  view: "unified" | "split";
  onView(view: "unified" | "split"): void;
  displayed: boolean;
  repositories: WorkspaceGitView;
  store: DraftStore;
  onDiff: ReturnType<typeof useWorkPages>["openDiff"];
  onRevision: ReturnType<typeof useWorkPages>["openRevision"];
  onActiveDiff(diff: ActiveDiff): void;
  onOpenContent(focusContent?: boolean): void;
  onLookup(
    path: string,
    state: EditorState,
    initialGroup: CodeNavigationRequest["initialGroup"],
  ): void;
}

const defaultLineHeight = 18;
const estimatedContextLines = 8;

function estimatedHeight(section: ReviewSection): number {
  const { additions = 0, deletions = 0 } = section.file;
  const lineCount: number = estimatedContextLines + additions + deletions;

  return defaultLineHeight * Math.min(lineCount, diffRenderLines);
}

export function DiffPageView(props: DiffPageProps): ReactElement {
  const { page, repositories, device, displayed } = props;
  const active: boolean = displayed && device.status === "online";
  const { t } = useTranslation();
  const displayState = useDeviceDisplayStates();
  const repo = repositories.repos.find((item) => item.id === page.repoId);

  if (repo?.available) {
    return <ContinuousReview {...props} active={active} repo={repo} />;
  }

  let message: ReactNode;

  if (!active) {
    message = t(($) => $.common[displayState(device).text]);
  } else if (repositories.error) {
    message = <ErrorNotice error={repositories.error} />;
  } else if (repositories.busy || !repositories.scan) {
    message = t(($) => $.git.discovering);
  } else if (repo) {
    message = t(($) => $.git.bareUnsupported);
  } else if (repositories.scanComplete) {
    message = t(($) => $.git.repoMissing);
  } else {
    message = t(($) => $.git.repoNotFoundYet);
  }

  return (
    <div className="p-4 text-sm text-muted-foreground">
      {message}
      <Button variant="ghost" disabled={!active} onClick={() => void repositories.discover()}>
        {t(($) => $.common.retry)}
      </Button>
    </div>
  );
}

function ContinuousReview({
  page,
  repo,
  device,
  workspaceId,
  view,
  onView,
  active,
  displayed,
  repositories,
  store,
  onDiff,
  onRevision,
  onActiveDiff,
  onOpenContent,
  onLookup,
  onReplace,
}: DiffPageProps & { repo: Repo; active: boolean }): ReactElement {
  const { t } = useTranslation();
  const deviceId = device.id;
  const hover = useCanHover();
  const mobile = useMobile();
  const drafts = useDrafts(store);
  const draft = useComposeDrafts().review({ deviceId, workspaceId });
  const target: GitTarget = { deviceId, workspaceId, repoId: repo.id };
  const { target: comparison, review } = page;
  const source = diffSource(comparison);
  const sections: ReviewSection[] = review?.sections ?? [];
  const list = review?.list;

  const viewport = useReviewViewport(page, sections, onReplace);

  const { scroll, visible, heights, recordPosition, restoreScrollAndRecordPosition } = viewport;

  const reading: boolean = useReviewInput({ displayed, anchorSelection: viewport.anchorSelection });
  const layout = mobile ? "unified" : view;

  const reader = useReview({
    repo: target,
    page,
    active,
    reading,
    discovery: repositories.read,
    prepare: layout === "split" ? prepareSplitPatch : undefined,
    visible,
    onReplace,
  });

  const { added, onAdded } = useReviewFeedback();

  const comments = useDiffComments({
    deviceId,
    workspaceId,
    repoPath: repo.path,
    source: comparison,
    page,
    sections,
    onReplace,
    onAdded,
  });

  function showBody(section: ReviewSection, index: number): boolean {
    // Measure the new list with all the bodies we already read before releasing any of them.
    if (visible.estimated && (section.shown || section.issue)) {
      return true;
    }

    return section.key === comments.editingKey || (index >= visible.first && index <= visible.last);
  }

  const releaseOffscreen = useEffectEvent(() => reader.releaseOutside(showBody));

  useEffect(() => {
    releaseOffscreen();
  }, [visible, comments.editingKey]);

  const currentFile = sections[visible.first]?.file;

  useLayoutEffect(() => {
    onActiveDiff({
      repoId: repo.id,
      target: page.target,
      file: currentFile && fileLocation(currentFile),
      files: list?.files,
    });
  }, [onActiveDiff, repo.id, page.target, currentFile, list]);

  const fileActions: ReviewFileActions = {
    restoreScrollAndRecordPosition,
    openRevision: onRevision,
    openContent: onOpenContent,
    receive: reader.receive,
  };

  const controls = (
    <ReviewControls
      {...{ device, page, sections, view, mobile, onView, added }}
      reader={reader}
      index={visible.first}
      disabled={!active || reader.busy}
    />
  );

  return (
    <section
      className="review-surface flex min-h-0 flex-1 flex-col"
      aria-label={t(($) => $.git.diffRegion)}
      onMouseDown={(event: MouseEvent<HTMLElement>): void => {
        if (event.button !== 0 || !(event.target instanceof Element)) {
          return;
        }

        // A press on the native scrollbar targets the viewport itself.
        if (event.target === scroll.current) {
          return;
        }

        const cell: Element | null = event.target.closest(".kiteline-diff .diff-code");

        if (!cell) {
          // Otherwise a press on an excluded note can drag the old range with both columns.
          if (event.currentTarget.dataset.selectionSide) {
            window.getSelection()?.removeAllRanges();
          }

          delete event.currentTarget.dataset.selectionSide;

          return;
        }

        if (layout === "unified") {
          event.currentTarget.dataset.selectionSide = "unified";

          return;
        }

        // Whole-file additions span the row. Other edits put new text on the right.
        const revised: boolean = cell.matches(".diff-code-insert, .diff-code ~ .diff-code");

        window.getSelection()?.removeAllRanges();
        event.currentTarget.dataset.selectionSide = revised ? "new" : "old";
      }}
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
          delete event.currentTarget.dataset.selectionSide;
        }

        if (event.key === "Escape") {
          comments.clearSelection();
        } else {
          lookupReviewSelection(event, repo.path, onLookup);
        }
      }}
    >
      <div
        ref={scroll}
        tabIndex={-1}
        className="scroll-area min-h-0 min-w-0 flex-1 overflow-auto [overflow-anchor:none]"
      >
        <ReviewHeading {...{ repo, target, comparison, list, active, repositories, onDiff }} />
        {!list && reader.busy && (
          <p role="status" className="p-2 text-xs">
            {t(($) => $.common.reading)}
          </p>
        )}
        {review && !sections.length && (
          <p className="p-2 text-xs">
            {t(($) => (review.becameEmpty ? $.git.reviewEmpty : $.git.noFileChanges))}
          </p>
        )}
        {sections.map((section, index) => {
          const render: boolean = showBody(section, index);
          const estimate: number = heights.get(section.key) ?? estimatedHeight(section);
          const placeholderHeight = render ? undefined : estimate;
          const last = index === sections.length - 1;
          const path = section.file.path;

          return (
            <section
              key={section.key}
              data-review-file={path ?? ""}
              onPointerDownCapture={(event) => recordPosition(section, event.currentTarget)}
              onKeyDownCapture={(event) => recordPosition(section, event.currentTarget)}
              onWheelCapture={(event) => {
                // A passive wheel can land on a placeholder after the viewport has moved.
                if (render) {
                  recordPosition(section, event.currentTarget);
                }
              }}
              style={{ minHeight: last ? undefined : placeholderHeight }}
              className={last ? "min-h-full" : undefined}
            >
              {render ? (
                <ReviewFile
                  estimate={estimate}
                  {...{ repo, target, source, section, hover }}
                  active={active}
                  discovery={repositories.read}
                  view={layout}
                  unsaved={!!path && hasUnsavedDraft(drafts, target, repo.path, [path])}
                  actions={fileActions}
                  comments={comments.controlsFor(section)}
                />
              ) : (
                <header className="truncate bg-muted p-1 text-xs">
                  <span className={gitStatusColor(section.file.status)}>{section.file.status}</span>{" "}
                  {path}
                </header>
              )}
            </section>
          );
        })}
      </div>
      {comments.detachedEditor}
      <ReviewDraft draft={draft} footer={{ inline: !mobile, controls }} />
    </section>
  );
}

function lookupReviewSelection(
  event: KeyboardEvent,
  repoPath: string,
  onLookup: DiffPageProps["onLookup"],
): void {
  const group = navigationShortcut(event);

  if (!group) {
    return;
  }

  const selection = window.getSelection();
  const node = selection?.focusNode;
  const code = node?.parentElement?.closest<HTMLElement>(".diff-code");
  const path = code?.closest<HTMLElement>("[data-review-file]")?.dataset.reviewFile;

  if (!selection || !node || !code || !path) {
    return;
  }

  event.preventDefault();
  const range = document.createRange();

  range.selectNodeContents(code);
  range.setEnd(node, selection.focusOffset);

  const chosen = selection.toString();

  const state = EditorState.create({
    doc: chosen || code.textContent || "",
    selection: {
      anchor: chosen ? 0 : range.toString().length,
      head: chosen.length || undefined,
    },
  });

  onLookup(childPath(repoPath, path), state, group);
}

function useReviewFeedback(): { added: boolean; onAdded(): void } {
  const [added, setAdded] = useState(false);
  const onAdded = useCallback(() => setAdded(true), []);

  useEffect(() => {
    if (!added) {
      return;
    }

    const timer = setTimeout(() => setAdded(false), reviewFeedbackDuration);

    return () => clearTimeout(timer);
  }, [added]);

  return { added, onAdded };
}

function ReviewControls({
  device,
  page,
  sections,
  index,
  disabled,
  reader,
  mobile,
  added,
  view,
  onView,
}: Pick<DiffPageProps, "device" | "page" | "view" | "onView"> & {
  sections: ReviewSection[];
  index: number;
  disabled: boolean;
  reader: ReturnType<typeof useReview>;
  mobile: boolean;
  added: boolean;
}): ReactElement {
  const nextView = view === "unified" ? "split" : "unified";
  const { t } = useTranslation();
  const current = sections[index];
  const updateButton = useRef<HTMLButtonElement>(null);
  const update: DiffPage["update"] = page.update;
  const newChanges: boolean = !!page.review?.changed && !reader.following;
  const showMissing: boolean = update?.status === "missing" && !newChanges && !reader.error;
  let notice: ReactNode;

  if (update?.status === "pending") {
    notice = t(($) => (device.status === "offline" ? $.common.offline : $.git.updatingReview));
  } else if (update?.status === "failed" || newChanges || showMissing) {
    let label: string = t(($) => $.git.updateChanges);
    let failure: unknown;
    let requestedFile: DiffLocation | undefined;

    if (update?.status === "failed") {
      label = t(($) => $.git.reviewUpdateFailed);
      failure = update.error;
      requestedFile = update.requestedFile;
    } else if (showMissing) {
      label = t(($) => $.git.reviewFileMissing);
    }

    notice = (
      <button
        type="button"
        title={failure ? errorMessage(failure) : undefined}
        disabled={disabled}
        className="max-w-full shrink-0 rounded bg-primary-soft px-1 py-0.5 font-semibold whitespace-normal text-primary underline underline-offset-2 can-hover:whitespace-nowrap"
        onClick={(event) => {
          if (!isPointerClick(event)) {
            updateButton.current?.focus({ preventScroll: true });
          }

          reader.update(requestedFile);
        }}
      >
        {label}
      </button>
    );
  } else if (reader.error) {
    notice = errorMessage(reader.error);
  } else if (current?.shown && !mobile && !added) {
    notice = (
      <span className="hidden text-muted-foreground can-hover:inline">
        {t(($) => $.git.commentHint)}
      </span>
    );
  }

  function goTo(index: number): void {
    const section = sections[index];
    const file: DiffLocation | undefined = section && fileLocation(section.file);

    if (file) {
      reader.jumpTo(file);
    }
  }

  return (
    <>
      <IconButton
        className="size-11 can-hover:size-7"
        label={t(($) => $.git.previousFile)}
        disabled={index <= 0}
        onClick={() => goTo(index - 1)}
      >
        <ChevronLeft />
      </IconButton>
      <Menu>
        <MenuTrigger
          render={<Button variant="ghost" className="h-full min-h-0 min-w-11 px-1 py-0 text-xs" />}
        >
          {current ? index + 1 : 0}/{sections.length}
        </MenuTrigger>
        <MenuContent portalClassName="review-surface">
          {sections.map((section, index) => (
            <MenuItem key={section.key} disabled={!section.file.path} onClick={() => goTo(index)}>
              <span className={gitStatusColor(section.file.status)}>{section.file.status}</span>{" "}
              {section.file.path ?? section.file.pathError}
            </MenuItem>
          ))}
        </MenuContent>
      </Menu>
      <IconButton
        className="size-11 can-hover:size-7"
        label={t(($) => $.git.nextFile)}
        disabled={index + 1 >= sections.length}
        onClick={() => goTo(index + 1)}
      >
        <ChevronRight />
      </IconButton>
      <span
        role="status"
        className="flex h-11 min-w-23 flex-1 items-center overflow-x-auto whitespace-nowrap can-hover:h-7 can-hover:min-w-40"
      >
        {notice}
        {added && <span className="ms-1">{t(($) => $.git.addedToReview)}</span>}
      </span>
      <IconButton
        ref={updateButton}
        label={t(($) => $.git.updateReview)}
        focusableWhenDisabled
        className="size-11 can-hover:size-7"
        disabled={disabled}
        onClick={() => reader.update()}
      >
        <RefreshCw />
      </IconButton>
      {!mobile && (
        <IconButton
          className="size-11 can-hover:size-7"
          label={t(($) => $.git.cycleDiffLayout, {
            current: t(($) => $.git[view]),
            next: t(($) => $.git[nextView]),
          })}
          onClick={() => onView(nextView)}
        >
          {view === "unified" ? <Rows2 /> : <Columns2 />}
        </IconButton>
      )}
    </>
  );
}

function ReviewHeading({
  repo,
  target,
  comparison,
  list,
  active,
  repositories,
  onDiff,
}: Pick<DiffPageProps, "repositories" | "onDiff"> & {
  active: boolean;
  repo: Repo;
  target: GitTarget;
  list?: GitDiffFiles;
  comparison: DiffTarget;
}): ReactElement {
  const { t } = useTranslation();
  const [details, setDetails] = useState<{ message: string }>();
  const { commit } = comparison;

  const metadata = useRepoRead(repo.id, repositories.read, {
    enabled: active && comparison.side === "commit",
    dependencies: [comparison.side === "commit" ? comparison.commitOid : undefined],
    async read({ signal }) {
      if (comparison.side === "commit") {
        const { deviceId, workspaceId, repoId } = target;

        return rpc(
          deviceId,
          "git.commitMessage",
          { workspaceId, repoId, commitOid: comparison.commitOid },
          signal,
        );
      }
    },
    receive: setDetails,
  });

  const files = list?.files ?? [];

  const displayCounts = files.every((file) => file.binary || file.additions !== undefined);

  const additions = files.reduce((sum, file) => sum + (file.additions ?? 0), 0);
  const deletions = files.reduce((sum, file) => sum + (file.deletions ?? 0), 0);
  let title: ReactNode = diffSourceLabel(t, comparison);

  if (comparison.side === "compare") {
    const base = comparison.originalBaseOid ?? comparison.baseOid;

    const tip = comparison.tipOid?.slice(0, shortOidLength);
    const shared = comparison.mode === "merge-base";
    const alternate = shared ? base : comparison.mergeBaseOid;
    const method = t(($) => (shared ? $.git.reviewAncestor : $.git.reviewDirect));
    const origin = `${method} ${comparison.baseOid.slice(0, shortOidLength)}`;
    const from = comparison.baseRef ? `${branchName(comparison.baseRef)} (${origin})` : origin;

    title = (
      <>
        <span>
          {from}
          {" → "}
          {comparison.tipRef && branchName(comparison.tipRef) + " "}
          {tip ?? t(($) => $.git.worktree)}
        </span>
        <button
          className="text-primary underline disabled:text-muted-foreground disabled:no-underline"
          type="button"
          disabled={!alternate}
          onClick={() => {
            if (alternate) {
              onDiff(repo, {
                ...comparison,
                mode: shared ? "direct" : "merge-base",
                baseOid: alternate,
              });
            }
          }}
        >
          {t(($) => (shared ? $.git.reviewUseDirect : $.git.reviewUseAncestor))}
        </button>
      </>
    );
  }

  return (
    <header className="border-b border-border px-2 py-1 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        {title}
        {commit && <span className="min-w-0 break-words font-medium">{commit.subject}</span>}
        <span className="ml-auto text-muted-foreground">
          {commit && `${commit.author} · ${new Date(commit.time).toLocaleString()} · `}
          {list && t(($) => $.git.reviewFiles, { count: list.totalCount })}
        </span>
        {list && displayCounts && (
          <span className="font-mono">
            <span className="text-success">+{additions}</span>{" "}
            <span className="text-destructive">−{deletions}</span>
          </span>
        )}
      </div>
      {details?.message && (
        <p className="whitespace-pre-wrap break-all">
          {details.message.startsWith(commit?.subject ?? "")
            ? details.message.slice(commit?.subject.length).trim()
            : details.message}
        </p>
      )}
      {commit && commit.parents.length > 1 && comparison.side === "commit" && (
        <select
          className="bg-background py-1"
          aria-label={t(($) => $.git.reviewParent)}
          value={comparison.parentOid ?? commit.parents[0]}
          onChange={(event) => onDiff(repo, { ...comparison, parentOid: event.target.value })}
        >
          {commit.parents.map((parent, index) => (
            <option value={parent} key={parent}>
              {t(($) => $.git.reviewParent)} {index + 1} · {parent.slice(0, shortOidLength)}
            </option>
          ))}
        </select>
      )}
      {!!metadata.error && <ErrorNotice error={metadata.error} />}
    </header>
  );
}
