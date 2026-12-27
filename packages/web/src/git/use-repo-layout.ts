import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { GitView } from "./view-header";

export interface RepoLayout {
  view: GitView;
  changesOpen: boolean;
  readingView: "history" | "branches" | "compare";
  readingOpen: boolean;
  maximumHeight?: number;
}

export function createRepoLayout(): RepoLayout {
  return {
    view: "changes",
    changesOpen: true,
    readingView: "history",
    readingOpen: true,
  };
}

export function useRepoLayout(
  browsing: { layout: RepoLayout },
  tabbed: boolean,
): {
  layout: RepoLayout;
  changesVisible: boolean;
  historyVisible: boolean;
  branchesVisible: boolean;
  compareVisible: boolean;
  selectView(view: GitView): void;
  toggleChanges(): void;
  toggleReading(): void;
  changeList: RefObject<HTMLDivElement | null>;
  changeRows: RefObject<HTMLDivElement | null>;
  maximumHeight: string | undefined;
  resizable: boolean;
  resize(height: number): void;
} {
  const [layout, setLayout] = useState(browsing.layout);
  const changeList = useRef<HTMLDivElement>(null);
  const changeRows = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  const split = !tabbed && layout.changesOpen && layout.readingOpen;
  const reading = layout.readingOpen ? layout.readingView : undefined;
  const visible = tabbed ? layout.view : reading;

  useLayoutEffect(() => {
    const list = changeList.current;
    const rows = changeRows.current;

    if (!split || !list || !rows) {
      return;
    }

    const observer = new ResizeObserver(() => {
      setOverflows(rows.offsetHeight > list.clientHeight);
    });

    observer.observe(rows);
    observer.observe(list);

    return () => observer.disconnect();
  }, [split]);

  function update(next: RepoLayout): void {
    browsing.layout = next;
    setLayout(next);
  }

  function selectView(view: GitView): void {
    if (view === "changes") {
      update({ ...layout, view, changesOpen: true });
    } else {
      update({ ...layout, view, readingView: view, readingOpen: true });
    }
  }

  const cap: string = layout.maximumHeight === undefined ? "50%" : `${layout.maximumHeight}px`;

  return {
    layout,
    changeList,
    changeRows,
    maximumHeight: split
      ? `clamp(var(--minimum-changes-height), ${cap}, 100% - var(--minimum-history-height))`
      : undefined,
    resizable: split && overflows,
    changesVisible: tabbed ? layout.view === "changes" : layout.changesOpen,
    historyVisible: visible === "history",
    branchesVisible: visible === "branches",
    compareVisible: visible === "compare",
    selectView,
    toggleChanges: () => update({ ...layout, view: "changes", changesOpen: !layout.changesOpen }),
    toggleReading: () => update({ ...layout, readingOpen: !layout.readingOpen }),
    resize(maximumHeight: number) {
      update({ ...layout, maximumHeight });
    },
  };
}
