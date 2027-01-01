import { createPortal, flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref,
  type ReactNode,
} from "react";
import { ArrowDown, ClipboardPaste, Copy, PenLine, TextSelect, X } from "lucide-react";
import { ComposePanel, isComposeShortcut, useComposeDraft } from "./compose";
import { droppedFiles, hasFiles, pastedFiles } from "../files/input";
import { startComposeUpload } from "./compose-files";
import { uploadTargetLabel } from "../files/format";
import { attachmentResultLabel } from "../files/attachment-status";
import { appModifier } from "../lib/app-modifier";
import {
  TerminalScreens,
  type TerminalScreenSnapshot,
  type RetainedTerminalScreen,
  type SessionAvailability,
} from "./screens";
import { IconButton } from "../components/icon-button";
import { api, rpc } from "../lib/api";
import { useWebCompatible, webCompatible } from "../lib/release";
import { Terminal } from "@xterm/xterm";
import { ErrorNotice } from "../components/error-notice";
import { TouchControls } from "./touch-controls";
import { terminalFileLinks } from "./file-links";
import { showFile } from "../files/navigation";
import { canHover } from "../lib/use-can-hover";
import { useMobile } from "../lib/use-mobile";
import { cn } from "../lib/utils";
import { releasedModifiers, type Modifiers } from "./auxiliary-input";
import { TerminalSearch } from "./terminal-search";
import { TerminalAuxKeys } from "./terminal-aux-keys";
import { TerminalNotice } from "./terminal-notice";
import type { TerminalLayoutFit } from "./layout-fit";
import { onFirstLayout, revealFinalRow } from "./clipped-screen";
import { FinalScreen } from "./end-result";
import { ContextMenu as ContextMenuPrimitive } from "@base-ui/react/context-menu";
import { ContextMenuContent } from "../components/ui/context-menu";
import { MenuItem } from "../components/ui/menu";
import { copyText } from "../lib/clipboard";
import { quoteTerminalSelection } from "./compose-drafts";

export interface TerminalActions {
  redraw(): void;
  fontSize(delta: number): void;
  enter(options: { focus: boolean; text: string; onSent?: () => void }): boolean;
  search(): void;
}
export interface TerminalCapabilities {
  title?: string;
  inputAvailable: boolean;
  unavailable: boolean;
  hasTerminal: boolean;
  searchOpen: boolean;
}

function hasOpenDialog(): boolean {
  // A closing drawer can still hide the page from assistive technology for one render.
  return document.querySelector('[role="dialog"][data-open]') !== null;
}

export function TerminalView({
  layoutFit,
  paneNotice,
  retained,
  deviceId,
  deviceName,
  workspaceId,
  workspacePath,
  sessionId,
  sessionName,
  availability,
  ref,
  onCapabilities,
  onClose,
  onRequestFocus,
  onInput,
  searchHost,
  paneActive,
  visible,
}: {
  paneNotice: ReactNode;
  retained: Map<string, RetainedTerminalScreen>;
  layoutFit: TerminalLayoutFit;
  deviceId: string;
  deviceName: string;
  workspaceId: string;
  workspacePath: string;
  sessionId: string;
  sessionName: string;
  availability?: SessionAvailability;
  ref?: Ref<TerminalActions>;
  onCapabilities(id: string, value: TerminalCapabilities | undefined): void;
  onClose(): void;
  onRequestFocus(): void;
  onInput(): void;
  searchHost: HTMLDivElement | null;
  paneActive: boolean;
  visible: boolean;
}): ReactNode {
  const { t } = useTranslation();
  const compatible = useWebCompatible();

  const element = useRef<HTMLDivElement>(null);
  const screens = useRef<TerminalScreens>(undefined);

  const [snapshot, setSnapshot] = useState<TerminalScreenSnapshot>({
    title: "",
    reading: false,
    modifiers: releasedModifiers,
    state: { status: "connecting" },
    inputAvailable: false,
  });

  const { terminal, title, reading, modifiers, state, inputAvailable, programCopy } = snapshot;

  const showEndNotice = state.status === "ended" || !!snapshot.endResult;

  const programCopyFailure =
    programCopy?.failure ??
    (programCopy && "error" in programCopy.request ? programCopy.request : undefined);

  useEffect(() => {
    if (!terminal) {
      return;
    }

    const canvas = element.current!;

    const provider = terminal.registerLinkProvider(
      terminalFileLinks(
        terminal,
        workspacePath,
        (target) => showFile({ deviceId, workspaceId, path: target.path }, target.line),
        () => {
          canvas.title = t(($) => $.terminal.openFileHint);
        },
        () => canvas.removeAttribute("title"),
      ),
    );

    return () => provider.dispose();
  }, [terminal, deviceId, workspaceId, workspacePath, t]);

  const preflight = useRef(false);
  const [notice, setNotice] = useState<unknown>();
  const [searchOpen, setSearchOpen] = useState(false);
  const [contextSelection, setContextSelection] = useState("");
  const [copyNotice, setCopyNotice] = useState<object>();

  useEffect(() => {
    if (!copyNotice) {
      return;
    }

    const timer = window.setTimeout(() => setCopyNotice(undefined), 1600);

    return () => window.clearTimeout(timer);
  }, [copyNotice]);

  const contextMenu = useRef<ContextMenuPrimitive.Root.Actions>(null);

  const {
    draft,
    text: composeDraft,
    open: composeOpen,
    uploads,
  } = useComposeDraft(deviceId, workspaceId, sessionId);

  const composeEditor = draft.editor;

  useSyncExternalStore(uploads.subscribe, uploads.snapshot);
  const attachment = uploads.attachmentSummary(draft.target);
  const hasAttachmentProblem = attachment.failed > 0 || attachment.unknown > 0;

  useLayoutEffect(() => draft.observeView(() => visible), [draft, visible]);
  useEffect(() => () => draft.setOpen(false), [draft]);
  const [directoryDrop, setDirectoryDrop] = useState(false);

  function attachFiles(files: File[]): void {
    if (!files.length) {
      return;
    }

    setDirectoryDrop(false);
    openCompose();

    void startComposeUpload({
      draft,
      uploads,
      workspacePath,
      files,
      label: uploadTargetLabel({ deviceName, targetName: sessionName, path: workspacePath }),
    });
  }

  function openCompose(): void {
    flushSync(() => draft.setOpen(true));

    const editor: HTMLTextAreaElement | null = composeEditor.current;

    // A read-only editor can block the iOS keyboard. Inert alone can leave the next key in xterm.
    if (mobile && !canHover() && editor?.readOnly) {
      terminal?.blur();

      return;
    }

    editor?.focus();
  }

  function composeFromMenu(): void {
    // Mount the target before unmounting the modal menu so finalFocus can find it.
    flushSync(() => draft.setOpen(true));

    flushSync(() => {
      contextMenu.current?.close();
      contextMenu.current?.unmount();
    });

    composeEditor.current?.focus();
  }

  const searchInput = useRef<HTMLInputElement>(null);
  const mobile = useMobile();
  const coveredByDraft = mobile && composeOpen;
  const canPaste = inputAvailable && typeof navigator.clipboard?.readText === "function";

  useEffect(() => {
    if (mobile) {
      contextMenu.current?.close();
    }
  }, [mobile]);

  useEffect(() => {
    if (!mobile) {
      screens.current?.display?.releaseModifiers();
    }
  }, [mobile]);

  useEffect(
    () =>
      onCapabilities(sessionId, {
        inputAvailable,
        unavailable: state.status === "ended" || state.status === "error",
        hasTerminal: !!terminal,
        title,
        searchOpen,
      }),
    [onCapabilities, sessionId, inputAvailable, terminal, title, searchOpen, state.status],
  );

  useEffect(() => () => onCapabilities(sessionId, undefined), [onCapabilities, sessionId]);
  const operations = useRef(new AbortController());

  useEffect(() => {
    operations.current = new AbortController();

    return () => operations.current.abort();
  }, []);

  function redisplay(scope: "retained" | "screen" = "retained") {
    const current = screens.current;

    if (!webCompatible() || preflight.current || !current || current.connecting) {
      return;
    }

    preflight.current = true;
    const signal = operations.current.signal;

    void api("/api/session", { signal })
      .then(() => {
        if (
          signal.aborted ||
          screens.current !== current ||
          !webCompatible() ||
          current.inputDisplay
        ) {
          return;
        }

        setNotice("");
        current.restore(scope);
      })
      .catch((error: unknown) => {
        if (!signal.aborted && screens.current === current) {
          setNotice(error);
        }
      })
      .finally(() => {
        preflight.current = false;
      });
  }

  useImperativeHandle(ref, () => ({
    redraw: () => void redraw(),
    fontSize: (delta) => screens.current?.display?.changeFontSize(delta),
    enter: ({ focus, text, onSent }): boolean => {
      const display = screens.current?.inputDisplayFor(terminal);

      if (!display || !terminal || hasOpenDialog()) {
        return false;
      }

      display.takeOver();
      if (focus) {
        if (coveredByDraft) {
          composeEditor.current?.focus();
        } else {
          display.focus();
        }
      }

      if (text) {
        if (coveredByDraft || !display.sendEntry) {
          return false;
        }

        // Text typed before creation has no known session. Never fall back to a later report.
        display.sendEntry(text.replaceAll("\n", "\r"), () => onSent?.());
      }

      return true;
    },
    search: () => {
      if (!terminal) {
        return;
      }

      setSearchOpen(true);
      searchInput.current?.focus();
    },
  }));

  async function redraw(): Promise<void> {
    const signal = operations.current.signal;

    setNotice("");
    try {
      await rpc(deviceId, "sessions.redraw", { workspaceId, sessionId }, signal);
    } catch (error) {
      if (!signal.aborted) {
        setNotice(error);
      }
    }
  }

  const currentSessionName = useEffectEvent(() => sessionName);

  useEffect(() => {
    const previous = retained.get(sessionId)?.screens;

    const current =
      previous ??
      new TerminalScreens(
        element.current!,
        { deviceId, workspaceId, sessionId },
        {
          changed: setSnapshot,
        },
      );

    retained.set(sessionId, { name: currentSessionName(), screens: current });
    if (previous) {
      current.attach(element.current!, setSnapshot);
    }

    screens.current = current;

    return () => {
      screens.current = undefined;
      current.detach();
    };
  }, [deviceId, workspaceId, sessionId, retained]);

  useEffect(() => {
    screens.current?.context({
      visible: visible && compatible,
      availability,
      onInput,
    });
  }, [visible, compatible, availability, onInput]);

  useLayoutEffect(() => {
    if (state.status === "ready" && visible) {
      return screens.current?.display?.followLayout(layoutFit);
    }
  }, [terminal, state.status, visible, layoutFit]);

  useLayoutEffect(() => {
    if (showEndNotice && terminal) {
      return onFirstLayout(terminal.element!.parentElement!, () => revealFinalRow(terminal));
    }
  }, [terminal, showEndNotice, snapshot.endResult?.reason]);

  useEffect(() => {
    Terminal.strings.promptLabel = t(($) => $.terminal.inputLabel);
    Terminal.strings.tooMuchOutput = t(($) => $.terminal.tooMuchOutput);
    terminal?.textarea?.setAttribute("aria-label", Terminal.strings.promptLabel);
    element.current?.removeAttribute("title");
  }, [terminal, t]);

  useEffect(() => {
    screens.current?.display?.configureKeyboard({ mobile });
  }, [terminal, mobile]);

  async function paste() {
    const current = screens.current?.inputDisplayFor(terminal);

    if (!current) {
      return;
    }

    try {
      if (!mobile) {
        current.focus();
      }

      const text = await navigator.clipboard.readText();

      if (screens.current?.inputDisplayFor(terminal) === current) {
        current.paste(text, onInput);
      }
    } catch (error) {
      setNotice(error);
    }
  }

  async function copySelection() {
    try {
      await copyText(contextSelection);
      setCopyNotice({});
    } catch (error) {
      setNotice(error);
    }
  }

  const auxiliary = useCallback(
    (value: string, modifiers?: Modifiers) => {
      const display = screens.current?.inputDisplayFor(terminal);

      if (!display) {
        return;
      }

      display.key(value, modifiers);
      if (!mobile) {
        display.focus();
      }
    },
    [mobile, terminal],
  );

  const noticeBatch = attachment.batch;

  const attachmentLabel =
    attachmentResultLabel(t, attachment) ??
    t(($) => $.files.attaching, { count: attachment.pending });

  let attachmentNotice: ReactNode;

  if (directoryDrop) {
    attachmentNotice = (
      <div role="status">
        <button
          type="button"
          className="block w-full whitespace-nowrap text-left text-xs text-destructive"
          aria-label={t(($) => $.files.dismissDirectoryDrop)}
          onClick={() => setDirectoryDrop(false)}
        >
          {t(($) => $.files.directoryDropUnsupported)}
        </button>
      </div>
    );
  } else if (noticeBatch && (hasAttachmentProblem || attachment.pending > 0)) {
    attachmentNotice = (
      <button
        type="button"
        className={cn(
          "block w-full text-left text-xs",
          hasAttachmentProblem ? "whitespace-normal break-words" : "whitespace-nowrap",
          hasAttachmentProblem ? "text-destructive" : "text-muted-foreground",
        )}
        onClick={() => uploads.show(noticeBatch.id)}
        title={attachmentLabel}
      >
        {attachmentLabel}
      </button>
    );
  }

  return (
    <section
      data-program-copy={programCopy ? "" : undefined}
      className="terminal-surface relative flex min-h-0 flex-1 flex-col"
      aria-label={t(($) => $.terminal.display)}
      onPasteCapture={(event) => {
        const files = pastedFiles(event.clipboardData);

        if (!files) {
          return;
        }

        event.preventDefault();
        event.stopPropagation();
        attachFiles(files);
      }}
      onDragOver={(event) => {
        if (hasFiles(event.dataTransfer)) {
          event.preventDefault();
        }
      }}
      onDrop={(event) => {
        const dropped = droppedFiles(event.dataTransfer);

        if (dropped.kind === "text") {
          return;
        }

        event.preventDefault();
        event.stopPropagation();
        setDirectoryDrop(false);
        if (dropped.kind === "directory") {
          openCompose();
          setDirectoryDrop(true);
        } else {
          attachFiles(dropped.files);
        }
      }}
      onKeyDownCapture={(event) => {
        if (!isComposeShortcut(event) || event.nativeEvent.isComposing) {
          return;
        }

        event.preventDefault();
        event.stopPropagation();
        openCompose();
      }}
    >
      <div
        inert={coveredByDraft}
        className={cn(
          "terminal-notices z-10 flex max-h-[50%] shrink-0 flex-col overflow-auto",
          !showEndNotice && "absolute inset-x-0 top-0",
        )}
      >
        {paneActive && paneNotice}
        <TerminalNotice
          deviceId={deviceId}
          state={state}
          endResult={snapshot.endResult}
          hasPreviousScreen={!!terminal}
          notice={notice}
          compatible={compatible}
          onRestore={(scope) => {
            onRequestFocus();
            redisplay(scope);
          }}
          onClose={onClose}
          onDismiss={() => setNotice("")}
        />
      </div>
      {snapshot.endResult && !coveredByDraft && <FinalScreen result={snapshot.endResult} />}
      <div
        inert={coveredByDraft}
        hidden={snapshot.endResult?.reason === "ended" && !terminal}
        className={cn(
          "terminal-viewport relative flex min-h-0 flex-1",
          showEndNotice && "flex-col",
        )}
      >
        {state.status === "ready" && state.clippedColumns && (
          <div
            role="status"
            className="terminal-width-hint absolute inset-x-0 top-0 truncate bg-muted px-2 text-xs text-muted-foreground"
          >
            {t(($) => $.terminal.widthHint, { columns: state.clippedColumns })}
          </div>
        )}
        <ContextMenuPrimitive.Root
          actionsRef={contextMenu}
          disabled={mobile}
          onOpenChange={(open) => {
            if (open) {
              setContextSelection(terminal?.getSelection() ?? "");
            }
          }}
        >
          <ContextMenuPrimitive.Trigger
            onTouchStart={(event) => event.preventBaseUIHandler()}
            render={
              <div
                ref={element}
                className="relative min-h-0 min-w-0 flex-1"
                onMouseDownCapture={(event) => {
                  // The enabled desktop menu owns this gesture, including in mouse-mode programs.
                  if (!mobile && event.button === 2) {
                    event.stopPropagation();
                  }
                }}
                onMouseMoveCapture={(event) => {
                  // Mouse reports count as input in xterm and would clear the local selection.
                  if (event.buttons === 0 && terminal?.hasSelection()) {
                    event.stopPropagation();
                  }
                }}
              />
            }
          />
          <ContextMenuContent finalFocus={() => composeEditor.current ?? true}>
            <MenuItem disabled={!contextSelection} onClick={() => void copySelection()}>
              <Copy />
              {t(($) => $.terminal.copySelected)}
            </MenuItem>
            <MenuItem
              disabled={!contextSelection}
              onClick={() => {
                draft.append(quoteTerminalSelection(contextSelection));
                composeFromMenu();
              }}
            >
              <PenLine />
              {t(($) => $.terminal.addToCompose)}
            </MenuItem>
            <MenuItem disabled={!canPaste} onClick={() => void paste()}>
              <ClipboardPaste />
              {t(($) => $.terminal.paste)}
            </MenuItem>
            <MenuItem disabled={!terminal} onClick={() => terminal?.selectAll()}>
              <TextSelect />
              {t(($) => $.terminal.selectAll)}
            </MenuItem>
            <div className="my-1 border-t border-border" />
            <MenuItem closeOnClick={false} onClick={composeFromMenu}>
              <PenLine />
              <span className="flex-1">
                {composeDraft ? t(($) => $.terminal.composeDraft) : t(($) => $.terminal.compose)}
              </span>
              <kbd className="pl-4 font-sans text-xs text-muted-foreground">
                {appModifier}+Shift+Enter
              </kbd>
            </MenuItem>
          </ContextMenuContent>
        </ContextMenuPrimitive.Root>
        {searchOpen &&
          searchHost &&
          createPortal(
            <TerminalSearch
              terminal={terminal}
              targetName={sessionName}
              active={paneActive}
              inputRef={searchInput}
              onClose={() => {
                setSearchOpen(false);
                if (coveredByDraft) {
                  composeEditor.current?.focus();
                } else if (terminal?.options.disableStdin) {
                  terminal.focus();
                } else {
                  screens.current?.display?.activateKeyboard();
                }
              }}
            />,
            searchHost,
          )}
        {terminal && (
          <TouchControls
            terminal={terminal}
            deviceId={deviceId}
            deviceName={deviceName}
            workspaceId={workspaceId}
            workspacePath={workspacePath}
            onCompose={(selection) => {
              draft.append(quoteTerminalSelection(selection));
              openCompose();
            }}
            onPaste={canPaste ? paste : undefined}
            onTap={() => {
              screens.current?.display?.activateKeyboard();
            }}
          />
        )}
        {programCopy && (
          <div
            role={programCopyFailure ? "alert" : "status"}
            className={cn(
              "terminal-program-copy z-10 flex max-w-[calc(100%_-_1rem)] items-start gap-1 rounded bg-[var(--terminal-chrome)] py-0.5 pr-0.5 pl-2 text-xs text-[var(--terminal-chrome-foreground)] shadow",
              showEndNotice ? "max-h-[50%] self-end overflow-auto" : "absolute top-2 right-2",
            )}
            onPointerDown={(event) => event.preventDefault()}
          >
            <div className="min-w-0">
              {"text" in programCopy.request && (
                <button
                  className="flex min-h-7 items-center gap-1.5 rounded px-1 outline-none hover:bg-white/10 focus-visible:ring-2 focus-visible:ring-ring"
                  title={programCopy.request.text.slice(0, 400)}
                  onClick={() => void screens.current?.copyProgramText(programCopy.request)}
                >
                  <Copy size={14} />
                  {t(($) => $.terminal.programCopy, {
                    count: programCopy.request.text.split("\n").length,
                  })}
                </button>
              )}
              {programCopyFailure && (
                <div className="max-h-40 overflow-auto break-words text-[#ffb4b9]">
                  {t(($) => $.terminal.programCopyFailed)}:{" "}
                  <ErrorNotice error={programCopyFailure.error} />
                </div>
              )}
            </div>
            <IconButton
              className="size-7"
              label={t(($) => $.common.dismiss)}
              onClick={() => screens.current?.clearProgramCopy(programCopy.request)}
            >
              <X />
            </IconButton>
          </div>
        )}
        {copyNotice && (
          <span
            role="status"
            className="pointer-events-none absolute bottom-3 left-3 rounded bg-[var(--terminal-chrome)] px-2 py-1 text-xs text-[var(--terminal-chrome-foreground)] shadow"
          >
            {t(($) => $.common.copied)}
          </span>
        )}
        {reading && (
          <div className="absolute bottom-3 right-4 rounded bg-[var(--terminal-chrome)] shadow">
            <IconButton
              label={t(($) => $.terminal.bottom)}
              onPointerDown={(event) => {
                if (event.pointerType === "mouse") {
                  event.preventDefault();
                }
              }}
              onClick={() => screens.current?.display?.scrollToBottom()}
            >
              <ArrowDown />
            </IconButton>
          </div>
        )}
      </div>
      <TerminalAuxKeys
        hidden={searchOpen && paneActive}
        available={inputAvailable}
        active={paneActive && !searchOpen && !coveredByDraft}
        mobile={mobile}
        modifiers={modifiers}
        onKey={auxiliary}
        onToggleModifier={(key) => {
          screens.current?.inputDisplayFor(terminal)?.toggleModifier(key);
        }}
        hasDraft={!!composeDraft}
        onCompose={openCompose}
      />
      {composeOpen && (
        <ComposePanel
          deviceId={deviceId}
          workspaceId={workspaceId}
          sessionId={sessionId}
          sessionName={sessionName}
          onFiles={attachFiles}
          attachmentNotice={attachmentNotice}
          mobile={mobile}
          onSend={
            inputAvailable
              ? async (action) => {
                  // Compose sends through RPC, so it must check Display's input gate here.
                  if (!screens.current?.inputDisplayFor(terminal)) {
                    return false;
                  }

                  const inserted = await draft.send(action);

                  if (inserted) {
                    onInput();
                  }

                  return inserted;
                }
              : undefined
          }
          editor={composeEditor}
          onClose={(reason) => {
            // Remove inert before returning focus to the terminal after insertion.
            flushSync(() => draft.setOpen(false));
            setDirectoryDrop(false);
            if (reason === "inactive" || hasOpenDialog()) {
              return;
            }

            if (!mobile) {
              screens.current?.display?.focus();
            } else if (reason === "inserted" && visible) {
              screens.current?.inputDisplayFor(terminal)?.activateKeyboard();
            }
          }}
        />
      )}
    </section>
  );
}
