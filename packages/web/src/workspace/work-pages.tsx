import { useLayoutEffect, useRef, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Circle, Files, GitCompareArrows, X } from "lucide-react";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "../components/ui/context-menu";
import { MenuItem } from "../components/ui/menu";
import { IconButton } from "../components/icon-button";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { isDirty } from "../files/drafts";
import { draftLabel } from "../files/draft-label";
import { diffSourceLabel, shortOidLength } from "../git/diff-source-label";
import { isPointerClick } from "../lib/activation";
import { hasUnfinishedComment } from "./pages";
import type { useWorkPages } from "./use-work-pages";

export function WorkPages({
  pages,
  hidden,
}: {
  pages: ReturnType<typeof useWorkPages>;
  hidden?: boolean;
}): ReactElement {
  const { t } = useTranslation();
  const strip = useRef<HTMLDivElement>(null);
  const discardedComment = useRef(false);

  useLayoutEffect(() => {
    const element = strip.current;

    if (!element) {
      return;
    }

    const selected = element.querySelector<HTMLElement>('[aria-current="true"]');

    const reveal = () => {
      const tab = selected?.parentElement;

      if (!tab || !element.clientWidth) {
        return;
      }

      const box = element.getBoundingClientRect();
      const current = tab.getBoundingClientRect();

      if (current.left < box.left) {
        element.scrollLeft += current.left - box.left;
      } else if (current.right > box.right) {
        element.scrollLeft += current.right - box.right;
      }
    };

    if (document.activeElement === element) {
      selected?.focus({ preventScroll: true });
    }

    reveal();
    const observer = new ResizeObserver(reveal);

    observer.observe(element);

    return () => observer.disconnect();
  }, [pages.active, pages.items.length]);

  return (
    <div
      hidden={hidden}
      className="hide-on-keyboard flex min-h-[var(--workbench-row-height)] shrink-0 border-b border-border bg-muted"
    >
      <div
        ref={strip}
        className="flex min-w-0 flex-1 overflow-x-auto focus-visible:ring-2"
        tabIndex={-1}
        role="group"
        aria-label={t(($) => $.shell.openWorkPages)}
      >
        {pages.items.map((page) => {
          const draft = pages.draftFor(page);

          function needsConfirmation(): boolean {
            return page.kind === "file" ? !!draft && isDirty(draft) : hasUnfinishedComment(page);
          }

          const unsaved: boolean =
            (page.kind === "file" || page.id !== pages.active) && needsConfirmation();

          let label: string;
          let title: string;

          if (page.kind === "file") {
            const path = draft ? draftLabel(draft) : page.path;

            label = path.split("/").at(-1) ?? path;
            title = `${path} · ${t(($) => $.common.files)}`;
          } else {
            const repository = page.repoPath ?? page.repoId;

            if (page.kind === "revision") {
              label = `${page.path.split("/").at(-1)} @ ${page.commitOid.slice(0, shortOidLength)}`;
              title = `${repository}/${page.path} @ ${page.commitOid}`;
            } else {
              label = diffSourceLabel(t, page.target);
              title = `${repository} · ${label}`;
            }
          }

          return (
            <div
              key={page.id}
              className={`flex max-w-72 shrink-0 items-center border-r border-border ${pages.active === page.id ? "bg-background" : ""}`}
            >
              <ContextMenu>
                <ContextMenuTrigger
                  render={
                    <button
                      title={title}
                      aria-label={unsaved ? `${title} · ${t(($) => $.files.unsaved)}` : title}
                      aria-current={pages.active === page.id ? "true" : undefined}
                      onClick={() => pages.select(page)}
                      className="flex min-h-9 min-w-0 items-center gap-2 px-3 text-sm max-desk:min-h-11"
                    >
                      {page.kind === "diff" ? (
                        <GitCompareArrows size={14} className="shrink-0" />
                      ) : (
                        <Files size={14} className="shrink-0" />
                      )}
                      <span className="truncate">{label}</span>
                      {unsaved && (
                        <Circle
                          size={7}
                          fill="currentColor"
                          className="shrink-0"
                          aria-label={t(($) => $.files.unsaved)}
                        />
                      )}
                    </button>
                  }
                />
                <ContextMenuContent>
                  <p className="max-w-72 px-2 py-1 text-xs break-all text-muted-foreground">
                    {title}
                  </p>
                  <MenuItem onClick={() => pages.select(page)}>{t(($) => $.common.open)}</MenuItem>
                  <MenuItem onClick={() => pages.close(page)}>
                    <X />
                    {t(($) => $.common.close)}
                  </MenuItem>
                </ContextMenuContent>
              </ContextMenu>

              <IconButton
                label={t(($) => $.common.closeNamed, { name: title })}
                onClick={(event) => {
                  if (!needsConfirmation() && !isPointerClick(event)) {
                    strip.current?.focus({ preventScroll: true });
                  }

                  pages.close(page);
                }}
              >
                <X size={13} />
              </IconButton>
            </div>
          );
        })}
      </div>
      <Dialog
        open={!!pages.closingComment}
        onOpenChange={(open) => {
          if (!open) {
            pages.cancelCommentClose();
          }
        }}
      >
        <DialogContent
          finalFocus={() => {
            if (!discardedComment.current) {
              return true;
            }

            discardedComment.current = false;
            const selected = strip.current?.querySelector<HTMLElement>('[aria-current="true"]');

            return selected ?? strip.current?.closest<HTMLElement>("section") ?? true;
          }}
        >
          <DialogHeader>
            <DialogTitle>{t(($) => $.git.discardUnaddedComment)}</DialogTitle>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={pages.cancelCommentClose}>
              {t(($) => $.common.cancel)}
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                discardedComment.current = true;
                pages.discardCommentAndClose();
              }}
            >
              {t(($) => $.git.discardCommentAndClose)}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
