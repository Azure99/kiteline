import { navigationShortcut, type CodeNavigationRequest } from "./code-navigation";
import { useResourceRetry } from "../lib/use-resource-retry";
import {
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
  type ReactElement,
} from "react";
import {
  Compartment,
  EditorSelection,
  EditorState,
  Text,
  type StateEffect,
} from "@codemirror/state";
import { EditorView, drawSelection, keymap, lineNumbers } from "@codemirror/view";
import { uncollapseUnchanged, unifiedMergeView } from "@codemirror/merge";
import { standardKeymap } from "@codemirror/commands";
import { syntaxHighlighting } from "@codemirror/language";
import { openSearchPanel, searchKeymap } from "@codemirror/search";
import { classHighlighter } from "@lezer/highlight";
import { useTranslation } from "react-i18next";
import { useTheme } from "../lib/appearance";
import { isMobile, useMobile } from "../lib/use-mobile";
import { codeLanguage } from "../lib/code-language";
import {
  editorTheme,
  editorScrollRestoration,
  resizeEditorFont,
  scrollSnapshot,
  scrollTarget,
  selectionForDocument,
} from "./editor-state";
import { editorPhrases } from "./editor-locale";
import { getFileFontSize, useFileFontSize } from "./font-size";

export interface ReadOnlyReaderHandle {
  openSearch(): void;
}

export interface ReadingLocation {
  offset: number;
  left?: number;
  line?: number;
}

// Expand matches in the search transaction so CodeMirror scrolls to the revealed text.
const revealDraftMatch = EditorState.transactionExtender.of((transaction) => {
  if (!transaction.isUserEvent("select.search")) {
    return null;
  }

  const match = transaction.newSelection.main;
  const effects: StateEffect<unknown>[] = [];

  for (const decorations of transaction.startState.facet(EditorView.decorations)) {
    if (typeof decorations === "function") {
      continue;
    }

    decorations.between(match.from, match.to, (start, end, decoration) => {
      // Collapsed lines replace a range. Deleted lines are widgets at a single position.
      if (decoration.spec.block && start < end) {
        effects.push(uncollapseUnchanged.of(start));
      }
    });
  }

  // CodeMirror already scrolls on Next and Previous. Select All only changes the selection.
  if (effects.length && transaction.isUserEvent("select.search.matches")) {
    effects.push(EditorView.scrollIntoView(match));
  }

  return { effects };
});

export function ReadOnlyReader({
  text,
  originalText,
  path,
  label,
  location,
  onSelection,
  onPosition,
  onLookup,
  ref,
}: {
  text: string | Text;
  originalText?: string;
  path: string;
  label: string;
  location?: ReadingLocation;
  onSelection?(line: { number: number; text: string }): void;
  onPosition?(position: ReadingLocation): void;
  onLookup?(state: EditorState, initialGroup: CodeNavigationRequest["initialGroup"]): void;
  ref?: Ref<ReadOnlyReaderHandle>;
}): ReactElement {
  const { t, i18n } = useTranslation();
  const dark = useTheme() === "dark";
  const mobile = useMobile();
  const fontSize = useFileFontSize(mobile);

  const document = useMemo(
    () => (typeof text === "string" ? Text.of(text.split("\n")) : text),
    [text],
  );

  const sourceDoc = useRef(document);
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView>(undefined);
  const [appearance] = useState(() => new Compartment());
  const [phrases] = useState(() => new Compartment());
  const [language] = useState(() => new Compartment());
  const resourceRetry = useResourceRetry();
  const [languageError, setLanguageError] = useState<unknown>();

  const reportSelection = useEffectEvent((state: EditorState): void => {
    const line = state.doc.lineAt(state.selection.main.from);

    onSelection?.({ number: line.number, text: line.text });
  });

  const reportPosition = useEffectEvent((editor: EditorView): void => {
    onPosition?.({ offset: editor.scrollDOM.scrollTop, left: editor.scrollDOM.scrollLeft });
  });

  const lookup = useEffectEvent(
    (state: EditorState, group: CodeNavigationRequest["initialGroup"]): boolean => {
      if (!onLookup) {
        return false;
      }

      onLookup(state, group);

      return true;
    },
  );

  const currentDocument = useEffectEvent(() => document);

  useLayoutEffect(() => {
    if (!host.current) {
      return;
    }

    const initialDocument = currentDocument();

    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: initialDocument,
        extensions: [
          editorTheme,
          editorScrollRestoration,
          originalText === undefined
            ? []
            : [
                unifiedMergeView({
                  original: originalText,
                  mergeControls: false,
                  collapseUnchanged: {},
                }),
                revealDraftMatch,
              ],
          EditorView.updateListener.of((update) => {
            if (update.selectionSet) {
              reportSelection(update.state);
            }
          }),
          EditorView.domEventHandlers({
            scroll(_event, editor) {
              reportPosition(editor);
            },
            keydown(event, editor) {
              const group = navigationShortcut(event);

              if (group && lookup(editor.state, group)) {
                event.preventDefault();

                return true;
              }

              return false;
            },
          }),
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          lineNumbers(),
          drawSelection(),
          syntaxHighlighting(classHighlighter),
          keymap.of([
            ...standardKeymap,
            ...searchKeymap.map((binding) =>
              binding.key === "Escape" ? { ...binding, stopPropagation: true } : binding,
            ),
          ]),
          appearance.of([]),
          phrases.of([]),
          language.of([]),
        ],
      }),
    });

    editor.dom.style.fontSize = `${getFileFontSize(isMobile())}px`;
    view.current = editor;
    sourceDoc.current = initialDocument;

    return () => {
      editor.destroy();
      view.current = undefined;
    };
  }, [path, originalText, appearance, phrases, language]);

  useLayoutEffect(() => {
    const editor = view.current;

    if (!editor || sourceDoc.current === document) {
      return;
    }

    const snapshot = scrollSnapshot(editor);

    editor.dispatch({
      changes: { from: 0, to: editor.state.doc.length, insert: document },
      selection: selectionForDocument(editor.state, document),
      effects: snapshot ? scrollTarget(document, snapshot) : [],
    });

    sourceDoc.current = document;
  }, [document, path]);

  useImperativeHandle(
    ref,
    () => ({
      openSearch() {
        if (view.current) {
          openSearchPanel(view.current);
        }
      },
    }),
    [],
  );

  useLayoutEffect(() => {
    const editor = view.current;

    if (editor) {
      resizeEditorFont(editor, fontSize);
    }
  }, [fontSize, path]);

  useLayoutEffect(() => {
    view.current?.dispatch({
      effects: [
        appearance.reconfigure([
          EditorView.darkTheme.of(dark),
          EditorView.contentAttributes.of({ "aria-label": label, tabindex: "0" }),
        ]),
      ],
    });
  }, [path, label, dark, appearance]);

  useLayoutEffect(() => {
    const editor = view.current;

    if (!editor) {
      return;
    }

    const position = editor.scrollSnapshot();

    editor.dispatch({ effects: phrases.reconfigure(EditorState.phrases.of(editorPhrases())) });
    // Changing phrases rebuilds CodeMirror's document view; that dispatch does not apply scroll effects.
    editor.dispatch({ effects: position });
  }, [path, i18n.resolvedLanguage, phrases]);

  useLayoutEffect(() => {
    const editor = view.current;

    if (!location || !editor) {
      return;
    }

    if (location.line !== undefined) {
      const line = editor.state.doc.line(Math.min(location.line, editor.state.doc.lines));

      editor.dispatch({
        selection: { anchor: line.from, head: line.to },
        effects: EditorView.scrollIntoView(EditorSelection.range(line.from, line.to), {
          y: "center",
        }),
      });
    } else {
      editor.scrollDOM.scrollTop = location.offset;
      editor.scrollDOM.scrollLeft = location.left ?? 0;
    }
  }, [path, location]);

  useEffect(() => {
    let active = true;
    const editor = view.current;
    const description = codeLanguage(path);

    setLanguageError(undefined);
    editor?.dispatch({ effects: language.reconfigure([]) });
    if (description && editor) {
      void description.load().then(
        (support) => {
          if (active) {
            editor.dispatch({ effects: language.reconfigure(support) });
          }
        },
        (error) => {
          if (active) {
            setLanguageError(error);
          }
        },
      );
    }

    return () => {
      active = false;
    };
  }, [path, language, resourceRetry]);

  return (
    <>
      {!!languageError && (
        <div role="status" className="shrink-0 px-3 py-1 text-xs text-muted-foreground">
          {t(($) => $.common.syntaxUnavailable)}
        </div>
      )}
      <div ref={host} className="isolate min-h-0 min-w-0 flex-1 overflow-hidden" />
    </>
  );
}
