import { flushSync } from "react-dom";
import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { ErrorNotice } from "../components/error-notice";
import { useTranslation } from "react-i18next";
import {
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
  type ReactElement,
} from "react";
import {
  Code,
  Copy,
  Download,
  Eye,
  FileOutput,
  FolderOpen,
  Fullscreen,
  Minimize2,
  MoreHorizontal,
  Minus,
  Plus,
  Quote,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  X,
} from "lucide-react";
import { Button } from "../components/ui/button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../components/ui/menu";
import { IconButton } from "../components/icon-button";
import { FocusCycleButton } from "../components/focus-cycle-button";
import { deferredView } from "../components/deferred-view";
import { ApiError } from "../lib/api";
import { navigateWorkspace } from "../lib/navigation";
import { parentPath } from "./paths";
import { useCopyFeedback } from "../lib/use-copy-feedback";
import { useMobile } from "../lib/use-mobile";
import {
  fileFontSize,
  maxFileFontPreference,
  minFileFontPreference,
  setFileFontPreference,
  useFileFontPreference,
} from "./font-size";
import {
  draftProblem,
  isDirty,
  useDrafts,
  useDraftVersion,
  type Draft,
  type DraftStore,
} from "./drafts";
import { DraftTabs } from "./draft-tabs";
import { draftLabel } from "./draft-label";
import { codeLineReference } from "./code-line-reference";
import { SaveDraftDialog } from "./save-draft-dialog";
import { TextEditor, type TextEditorHandle, type TextLocation } from "./text-editor";
import type { CodeNavigationRequest } from "./code-navigation";
import type { MarkdownPreviewHandle } from "./markdown-preview";
import { formatBytes } from "./format";
import { downloadFile } from "./content";
import { useDraftDiskCheck } from "./use-disk-check";
import type { useTerminalFocus } from "../terminal/use-terminal-focus";

const MarkdownPreview = deferredView(async () => ({
  default: (await import("./markdown-preview")).MarkdownPreview,
}));

export interface DraftViewHandle {
  focus(): void;
}

export function DraftView({
  ref,
  store,
  draft,
  unavailable,
  readError,
  readBusy = false,
  onRetryRead,
  focusMode,
  editorVisible = true,
  htmlPreviewVisible = true,
  showTabs = true,
  location,
  onLocationFinished,
  onReadingLocation,
  onNavigateName,
  onOpenContainingDirectory,
}: {
  ref?: Ref<DraftViewHandle>;
  focusMode?: ReturnType<typeof useTerminalFocus>;
  editorVisible?: boolean;
  htmlPreviewVisible?: boolean;
  showTabs?: boolean;
  location?: TextLocation;
  onLocationFinished?(location: TextLocation, focusEditor?: () => void): void;
  onReadingLocation?(location: TextLocation): void;
  onNavigateName?(request: CodeNavigationRequest): void;
  onOpenContainingDirectory?(): void;
  store: DraftStore;
  draft: Draft;
  unavailable?: string;
  readError?: unknown;
  readBusy?: boolean;
  onRetryRead?(): void;
}): ReactElement {
  const { t } = useTranslation();
  const fontPreference = useFileFontPreference();
  const mobile = useMobile();

  const editor = useRef<TextEditorHandle>(null);

  useImperativeHandle(ref, () => ({ focus: () => editor.current?.focus() }), []);
  const [searchFromMenu, setSearchFromMenu] = useState(false);
  const [workspaceQuery, setWorkspaceQuery] = useState<string>();
  const menuActions = useRef<MenuPrimitive.Root.Actions>(null);

  function closeMenuForSearch() {
    // Release the menu focus lock within the touch gesture so Android can focus the target.
    flushSync(() => setSearchFromMenu(true));

    flushSync(() => {
      menuActions.current?.close();
      menuActions.current?.unmount();
    });
  }

  const all = useDrafts(store);

  // Editing updates this draft without notifying the entire open-files list.
  useDraftVersion(store, draft);
  const loading = !draft.state && readBusy;
  const busy = draft.operation?.kind ?? (loading ? "loading" : undefined);
  const [saveAs, setSaveAs] = useState(false);
  const saveAsDisabled = !draft.state || !!busy || !!unavailable;
  const openSaveAs = () => setSaveAs(true);

  const diskCheck = useDraftDiskCheck({
    store,
    draft,
    unavailable,
    loading,
    active: editorVisible,
    onSaveAs: saveAsDisabled ? undefined : openSaveAs,
  });

  const problem = draftProblem(draft) ?? readError;

  let previewType: "html" | "markdown" | undefined;

  if (/\.html?$/i.test(draft.path)) {
    previewType = "html";
  } else if (/\.(md|markdown)$/i.test(draft.path)) {
    previewType = "markdown";
  }

  const [htmlPreview, setHtmlPreview] = useState(false);

  if (htmlPreview && previewType !== "html") {
    setHtmlPreview(false);
  }

  let preview: typeof previewType;

  if (previewType === "markdown" && draft.view.markdownPreview) {
    preview = "markdown";
  } else if (previewType === "html" && htmlPreview) {
    preview = "html";
  }

  const currentFontSize = fileFontSize(mobile, fontPreference);

  const setPreview = useCallback(
    (value?: "markdown" | "html") => {
      if (previewType === "markdown") {
        draft.view.markdownPreview = value === "markdown";
        store.changed(draft, false);
      } else {
        setHtmlPreview(value === "html");
      }
    },
    [draft, previewType, store],
  );

  const markdown = useRef<MarkdownPreviewHandle>(null);
  const [sourceLocation, setSourceLocation] = useState<TextLocation>();
  const editorLocation = location ?? sourceLocation;

  function togglePreview() {
    const line = preview === "markdown" ? markdown.current?.rememberPosition() : undefined;

    if (line) {
      setSourceLocation({ line });
    }

    setPreview(preview ? undefined : previewType);
  }

  useLayoutEffect(() => {
    if (preview && editorLocation) {
      markdown.current?.rememberPosition();
      setPreview(undefined);
    }
  }, [preview, editorLocation, setPreview]);

  const { copied, error: copyError, copy, reset: resetCopy } = useCopyFeedback();

  const tabs = all.filter(
    (item) => item.deviceId === draft.deviceId && item.workspaceId === draft.workspaceId,
  );

  function save() {
    if (!store.canSave(draft)) {
      return;
    }

    if (!draft.path) {
      setSaveAs(true);

      return;
    }

    void diskCheck.save();
  }

  const downloadDisabled = !!unavailable || !draft.path;
  const download = () => downloadFile(draft);

  if (!store.has(draft)) {
    return <div className="p-4 text-sm text-muted-foreground">{t(($) => $.files.closed)}</div>;
  }

  function previewToggleLabel(): string {
    if (preview) {
      return t(($) => $.files.editSource);
    }

    if (previewType === "html") {
      return t(($) => $.files.previewHtml);
    }

    return t(($) => $.files.previewMarkdown);
  }

  function renderDraftContent(): ReactElement | false {
    if (draft.state && preview === "html") {
      return (
        htmlPreviewVisible && (
          <iframe
            title={t(($) => $.files.previewHtml)}
            className="min-h-0 w-full flex-1 border-0 bg-white"
            sandbox="allow-scripts"
            srcDoc={'<!doctype html><base href="about:srcdoc">' + draft.state.doc.toString()}
          />
        )
      );
    }

    if (draft.state && preview === "markdown") {
      return (
        <MarkdownPreview
          target={draft}
          text={draft.state.doc.toString()}
          ref={markdown}
          view={draft.view}
          visible={editorVisible && !editorLocation}
        />
      );
    }

    if (draft.state) {
      return (
        editorVisible && (
          <TextEditor
            onReadingLocation={onReadingLocation}
            ref={editor}
            key={draft.id}
            {...{ draft, store }}
            location={editorLocation}
            onLocationFinished={(applied, focusEditor) => {
              setSourceLocation((current) => (current === applied ? undefined : current));
              if (location === applied) {
                onLocationFinished?.(applied, focusEditor);
              }
            }}
            wrap={previewType === "markdown"}
            onSave={() => {
              if (!unavailable) {
                save();
              }
            }}
            onNavigateName={unavailable ? undefined : onNavigateName}
          />
        )
      );
    }

    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4 text-sm text-muted-foreground">
        {busy ? t(($) => $.common.reading) : t(($) => $.files.noText)}
        {!busy && (
          <Button variant="outline" disabled={!!unavailable || !onRetryRead} onClick={onRetryRead}>
            <RefreshCw />
            {t(($) => $.common.retry)}
          </Button>
        )}
      </div>
    );
  }

  function saveStatus(): string {
    if (busy === "saving") {
      return t(($) => $.files.saving);
    }

    if (busy === "checking") {
      return t(($) => $.files.checking);
    }

    if (isDirty(draft)) {
      return t(($) => $.files.unsaved);
    }

    if (draft.state && draft.path) {
      return t(($) => $.common.saved);
    }

    return "";
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {showTabs && <DraftTabs store={store} tabs={tabs} draft={draft} hidden={focusMode?.active} />}
      <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-end border-b border-border px-1">
        <span
          className="min-w-0 flex-1 basis-32 truncate px-2 text-xs max-desk:basis-0 max-desk:text-left max-desk:[direction:rtl]"
          title={`${draft.deviceName} / ${draft.workspaceName}\n${draft.resolvedPath ?? draftLabel(draft)}`}
        >
          <span dir="ltr">{draftLabel(draft)}</span>
        </span>
        <div className="ml-auto flex max-w-full flex-wrap justify-end">
          {previewType && (
            <IconButton label={previewToggleLabel()} onClick={togglePreview}>
              {preview ? <Code /> : <Eye />}
            </IconButton>
          )}
          {editorVisible && !preview && (
            <IconButton
              label={t(($) => $.files.copyCodeLineReference)}
              disabled={!draft.state}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => void copy(codeLineReference(draft), draft.id)}
            >
              <Quote />
            </IconButton>
          )}
          {focusMode && (
            <FocusCycleButton
              active={focusMode.active}
              fullscreen={focusMode.fullscreen}
              next={focusMode.next}
              enterFocusLabel={t(($) => $.files.enterFocus)}
              onClick={focusMode.toggle}
            />
          )}
          <IconButton
            label={t(($) => $.files.saveFile)}
            focusableWhenDisabled
            disabled={!store.canSave(draft) || !!unavailable}
            onClick={save}
          >
            <Save />
          </IconButton>
          <Menu
            actionsRef={menuActions}
            onOpenChange={(open) => {
              if (open) {
                setSearchFromMenu(false);
                setWorkspaceQuery(editor.current?.navigationQuery());
              }
            }}
          >
            <MenuTrigger
              render={
                <Button variant="ghost" size="icon" aria-label={t(($) => $.files.moreActions)} />
              }
            >
              <MoreHorizontal />
            </MenuTrigger>
            <MenuContent finalFocus={searchFromMenu ? false : undefined}>
              {editorVisible && draft.state && !preview && (
                <>
                  <MenuItem
                    closeOnClick={false}
                    onClick={() => {
                      closeMenuForSearch();
                      editor.current?.openSearch();
                    }}
                  >
                    <Search />
                    {t(($) => $.files.findReplace)}
                  </MenuItem>
                  {onNavigateName && (
                    <MenuItem
                      closeOnClick={false}
                      disabled={workspaceQuery === undefined || !!unavailable}
                      onClick={() => {
                        closeMenuForSearch();
                        editor.current?.navigateName("definitions");
                      }}
                    >
                      <Search className="shrink-0" />
                      <span className="min-w-0 truncate" title={workspaceQuery}>
                        {workspaceQuery === undefined
                          ? t(($) => $.files.noNameToFind)
                          : t(($) => $.files.findName, { query: workspaceQuery })}
                      </span>
                    </MenuItem>
                  )}
                </>
              )}
              <MenuItem
                disabled={!draft.state}
                onClick={() => void copy(draft.state!.doc.toString(), draft.id)}
              >
                <Copy />
                {t(($) => $.files.copyText)}
              </MenuItem>
              <MenuItem
                disabled={!draft.path}
                onClick={() => {
                  if (onOpenContainingDirectory) {
                    onOpenContainingDirectory();
                  } else {
                    navigateWorkspace(
                      draft,
                      "files",
                      {
                        folder: parentPath(draft.path),
                        reveal: draft.path,
                        search: undefined,
                        line: undefined,
                      },
                      { intent: "view" },
                    );
                  }
                }}
              >
                <FolderOpen />
                {t(($) => $.files.openContainingDirectory)}
              </MenuItem>
              <MenuItem disabled={downloadDisabled} onClick={download}>
                <Download />
                {t(($) => $.files.downloadFile)}
              </MenuItem>
              <div className="my-1 border-t border-border" />
              <MenuItem disabled={diskCheck.disabled} onClick={() => void diskCheck.check()}>
                <RefreshCw />
                {t(($) => $.files.checkDisk)}
              </MenuItem>
              <MenuItem disabled={saveAsDisabled} onClick={openSaveAs}>
                <FileOutput />
                {t(($) => $.files.saveAs)}
              </MenuItem>
              {draft.state && preview !== "html" && (
                <>
                  <div className="my-1 border-t border-border" />
                  <div className="px-2 py-1 text-xs text-muted-foreground" aria-live="polite">
                    {t(($) => $.files.fontSize, { size: currentFontSize })}
                  </div>
                  <MenuItem
                    closeOnClick={false}
                    disabled={currentFontSize >= maxFileFontPreference}
                    onClick={() => setFileFontPreference(currentFontSize + 1)}
                  >
                    <Plus />
                    {t(($) => $.files.fontLarger)}
                  </MenuItem>
                  <MenuItem
                    closeOnClick={false}
                    disabled={currentFontSize <= minFileFontPreference}
                    onClick={() => setFileFontPreference(currentFontSize - 1)}
                  >
                    <Minus />
                    {t(($) => $.files.fontSmaller)}
                  </MenuItem>
                  <MenuItem
                    closeOnClick={false}
                    disabled={fontPreference === undefined}
                    onClick={() => setFileFontPreference(undefined)}
                  >
                    <RotateCcw />
                    {t(($) => $.files.fontDefault)}
                  </MenuItem>
                </>
              )}
              {focusMode && (focusMode.canFullscreen || focusMode.fullscreen) && (
                <>
                  <div className="my-1 border-t border-border" />
                  <MenuItem onClick={() => void focusMode.toggleFullscreen()}>
                    {focusMode.fullscreen ? <Minimize2 /> : <Fullscreen />}
                    {t(($) =>
                      focusMode.fullscreen ? $.terminal.exitFullscreen : $.terminal.enterFullscreen,
                    )}
                  </MenuItem>
                </>
              )}
            </MenuContent>
          </Menu>
        </div>
      </div>
      {(unavailable ||
        store.overLimit(draft) ||
        draft.notice ||
        draft.diskChanged ||
        problem ||
        copyError) && (
        <div className="shrink-0 space-y-1 border-b border-border px-3 py-2 text-xs">
          {unavailable && <p role="status">{unavailable}</p>}
          {store.overLimit(draft) && <p role="status">{t(($) => $.files.shrinkToSave)}</p>}
          {draft.notice && <p role="status">{t(($) => $.files[draft.notice!])}</p>}
          {draft.diskChanged && <p role="status">{t(($) => $.files.diskChanged)}</p>}
          {!!problem && (
            <div role="alert" className="break-words text-destructive">
              <ErrorNotice error={problem} context="save" />
            </div>
          )}
          {copyError && (
            <div role="alert" className="flex items-start gap-2 text-destructive">
              <div className="min-w-0 flex-1 break-words">
                <ErrorNotice error={copyError.error} />
              </div>
              <IconButton
                label={t(($) => $.common.dismiss)}
                onPointerDown={(event) => event.preventDefault()}
                onClick={resetCopy}
              >
                <X />
              </IconButton>
            </div>
          )}
          {!!(
            diskCheck.available &&
            draft.error instanceof ApiError &&
            (draft.error.code === "conflict" || draft.error.outcome === "unknown")
          ) && (
            <Button
              variant="outline"
              disabled={diskCheck.disabled}
              onClick={() => void diskCheck.check()}
            >
              {t(($) => $.files.checkDisk)}
            </Button>
          )}
        </div>
      )}
      {renderDraftContent()}
      <div className="flex min-h-6 shrink-0 flex-wrap items-center justify-between gap-x-3 border-t border-border px-3 text-[11px] text-muted-foreground">
        <span className="flex gap-3">
          <span>{saveStatus()}</span>
          <span role="status">{copied === draft.id ? t(($) => $.common.copied) : ""}</span>
        </span>
        {draft.state && (
          <span>
            {formatBytes(draft.bytes)} · UTF-8{draft.format.bom ? " BOM" : ""} ·{" "}
            {draft.format.mixedLineEndings
              ? t(($) => $.files.mixedEol, { format: draft.format.lineEnding.toUpperCase() })
              : draft.format.lineEnding.toUpperCase()}
          </span>
        )}
      </div>
      {diskCheck.dialog}
      {saveAs && (
        <SaveDraftDialog
          store={store}
          draft={draft}
          onClose={() => setSaveAs(false)}
          onSaved={() => setSaveAs(false)}
        />
      )}
    </div>
  );
}
