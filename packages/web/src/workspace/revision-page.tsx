import type { CodeNavigationRequest } from "../files/code-navigation";
import { useEffect, useMemo, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { FilePenLine, PenLine, Search } from "lucide-react";
import { useRef } from "react";
import type { EditorState } from "@codemirror/state";
import { ErrorNotice } from "../components/error-notice";
import { IconButton } from "../components/icon-button";
import { Button } from "../components/ui/button";
import { showFile } from "../files/navigation";
import { childPath } from "../files/paths";
import { ReadOnlyReader, type ReadOnlyReaderHandle } from "../files/read-only-reader";
import { DiffCommentEditor } from "../git/diff-comment";
import { shortOidLength } from "../git/diff-source-label";
import { useRepoRead, type WorkspaceGitView } from "../git/use-repos";
import { rpc } from "../lib/api";
import { TextDraft } from "../lib/text-draft";
import { useMobile } from "../lib/use-mobile";
import { useComposeDrafts } from "../terminal/compose";
import { ReviewDraft, reviewFeedbackDuration } from "./review-draft";
import type { RevisionPage } from "./pages";

export function RevisionPageView({
  page,
  deviceId,
  workspaceId,
  active,
  repositories,
  onLookup,
}: {
  page: RevisionPage;
  deviceId: string;
  workspaceId: string;
  active: boolean;
  repositories: WorkspaceGitView;
  onLookup(
    path: string,
    state: EditorState,
    initialGroup: CodeNavigationRequest["initialGroup"],
  ): void;
}): ReactElement {
  const { t } = useTranslation();
  const mobile = useMobile();
  const review = useComposeDrafts().review({ deviceId, workspaceId });
  const [text, setText] = useState<string>();
  const [comment, setComment] = useState(page.comment);
  const [selected, setSelected] = useState<{ number: number; text: string }>();
  const [added, setAdded] = useState(false);
  const reader = useRef<ReadOnlyReaderHandle>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const { repoId, commitOid, path } = page;
  const repo = repositories.repos.find((entry) => entry.id === repoId);
  const fullPath = repo && childPath(repo.path, path);
  const location = useMemo(() => page.position, [page]);
  const oid = commitOid.slice(0, shortOidLength);

  const result = useRepoRead(repoId, repositories.read, {
    enabled: active && !!repo?.available,
    dependencies: [commitOid, path],
    read: ({ signal }) =>
      rpc(deviceId, "git.commitFile", { workspaceId, repoId, commitOid, path }, signal),
    receive(file) {
      setText(file.text);
    },
  });

  useEffect(() => {
    if (!added) {
      return;
    }

    const timer = setTimeout(() => setAdded(false), reviewFeedbackDuration);

    return () => clearTimeout(timer);
  }, [added]);

  function edit(next: RevisionPage["comment"]): void {
    page.comment = next;
    setComment(next);
  }

  const error = result.error ?? repositories.error;

  const controls = (
    <>
      {selected && !comment && (
        <Button
          variant="ghost"
          className="h-full min-h-0 py-0 text-xs"
          onClick={() => {
            edit({
              line: selected.number,
              quote: selected.text,
              draft: new TextDraft({ text: "" }),
            });
          }}
        >
          <PenLine />
          {t(($) => $.git.comment)} · {selected.number}
        </Button>
      )}
      <span className="min-w-0 flex-1 truncate" role="status">
        {added && t(($) => $.git.addedToReview)}
      </span>
    </>
  );

  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-8 shrink-0 items-center gap-2 border-b border-border bg-muted px-2 text-xs can-hover:h-7">
        <span className="shrink-0 text-primary" title={commitOid}>
          {t(($) => $.git.revisionReadOnly, { oid })}
        </span>
        <span className="min-w-0 flex-1 truncate" title={path}>
          {path}
        </span>
        <IconButton
          label={t(($) => $.files.findInReading)}
          className="h-8 w-11 can-hover:size-6"
          onClick={() => reader.current?.openSearch()}
        >
          <Search />
        </IconButton>
        {fullPath && (
          <IconButton
            label={t(($) => $.git.openWorktree)}
            className="h-8 w-11 can-hover:size-6"
            onClick={() => showFile({ deviceId, workspaceId, path: fullPath })}
          >
            <FilePenLine />
          </IconButton>
        )}
      </header>
      {!!error && (
        <div role="alert" className="p-2 text-sm">
          <ErrorNotice error={error} />
          <Button variant="outline" onClick={() => void result.refresh()}>
            {t(($) => $.common.retry)}
          </Button>
        </div>
      )}
      {!error && !repo?.available && repositories.scanComplete && (
        <p role="alert">{t(($) => $.git.repoMissing)}</p>
      )}
      {result.busy && text === undefined && <p role="status">{t(($) => $.common.reading)}</p>}
      {text !== undefined && fullPath && (
        <ReadOnlyReader
          ref={reader}
          label={t(($) => $.git.revisionReadOnly, { oid })}
          text={text}
          path={path}
          location={location}
          onSelection={setSelected}
          onLookup={(state, group) => onLookup(fullPath, state, group)}
          onPosition={(position) => {
            page.position = position;
          }}
        />
      )}
      {comment && fullPath && (
        <div className="shrink-0">
          <div className="truncate px-2 text-xs text-muted-foreground">
            {comment.line} · {comment.quote}
          </div>
          <DiffCommentEditor
            draft={comment.draft}
            editorRef={(element) => {
              if (element && !editor.current && !comment.draft.snapshot().text) {
                element.focus();
              }

              editor.current = element;
            }}
            onAdd={() => {
              review.append(
                `${fullPath}:${comment.line} (commit ${oid})\n ${comment.quote}\n\n${comment.draft.snapshot().text}`,
              );

              edit(undefined);
              setAdded(true);
            }}
            onCancel={() => edit(undefined)}
          />
        </div>
      )}
      <ReviewDraft draft={review} footer={{ inline: !mobile, controls }} />
    </section>
  );
}
