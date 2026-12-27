import {
  useRef,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { IconButton } from "./icon-button";

type Row = { path: string };

type OpenMethod = "pointer" | "keyboard";

export interface ListSelection<Item extends Row> {
  row(
    item: Item,
    open: (method: OpenMethod) => void,
  ): {
    "data-select-path": string;
    "aria-pressed": boolean;
    onClick(event: MouseEvent<HTMLButtonElement>): void;
    onKeyDown(event: KeyboardEvent<HTMLButtonElement>): void;
  };
  toggle(item: Item): void;
  targets(item: Item): Item[];
}

export function useListSelection<Item extends Row>({
  items,
  selected,
  actionTargets = selected,
  selecting,
  onSelect,
  onCancel,
}: {
  items: readonly Item[];
  selected: Item[];
  actionTargets?: Item[];
  selecting: boolean;
  onSelect(next: Item[]): void;
  onCancel(): void;
}): ListSelection<Item> {
  const anchor = useRef<string>(undefined);
  const chosen = new Set(selected.map((item) => item.path));

  function toggle(item: Item): void {
    anchor.current = item.path;
    if (chosen.has(item.path)) {
      onSelect(selected.filter((entry) => entry.path !== item.path));
    } else {
      onSelect([...selected, item]);
    }
  }

  function extend(item: Item, from?: string): void {
    anchor.current ??= from ?? item.path;
    const start = items.findIndex((entry) => entry.path === anchor.current);
    const end = items.indexOf(item);

    if (start < 0) {
      anchor.current = item.path;
      onSelect([item]);

      return;
    }

    onSelect(items.slice(Math.min(start, end), Math.max(start, end) + 1));
  }

  return {
    toggle,
    targets: (item) => (chosen.has(item.path) ? actionTargets : [item]),
    row(item, open) {
      function activate(method: OpenMethod): void {
        anchor.current = item.path;
        onSelect([item]);
        open(method);
      }

      return {
        "data-select-path": item.path,
        "aria-pressed": chosen.has(item.path),
        onClick(event) {
          if (selecting || event.ctrlKey || event.metaKey) {
            toggle(item);
          } else if (event.shiftKey) {
            extend(item);
            anchor.current = item.path;
          } else {
            activate("pointer");
          }
        },
        onKeyDown(event) {
          if (event.altKey || event.nativeEvent.isComposing) {
            return;
          }

          const command = event.ctrlKey || event.metaKey;

          if (command && event.key.toLowerCase() === "a") {
            event.preventDefault();
            anchor.current = item.path;
            onSelect([...items]);

            return;
          }

          if (command) {
            return;
          }

          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            anchor.current = undefined;
            onCancel();
          } else if (event.key === " ") {
            event.preventDefault();
            if (!event.repeat) {
              toggle(item);
            }
          } else if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            activate("keyboard");
          } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
            event.preventDefault();
            const current = items.indexOf(item);
            const next = items[current + (event.key === "ArrowUp" ? -1 : 1)];

            if (!next) {
              return;
            }

            if (event.shiftKey) {
              extend(next, item.path);
            } else {
              anchor.current = next.path;
            }

            const list = event.currentTarget.closest("[data-select-list]");
            const rows = list?.querySelectorAll<HTMLButtonElement>("[data-select-path]");

            Array.from(rows ?? [])
              .find((row) => row.dataset.selectPath === next.path)
              ?.focus();
          }
        },
      };
    },
  };
}

export function SelectionBar({
  count,
  removed,
  children,
  onCancel,
}: {
  count: number;
  removed: number;
  children: ReactNode;
  onCancel(): void;
}): ReactElement {
  const { t } = useTranslation();
  const label = t(($) => $.common.selectedCount, { count });
  const notice = removed ? t(($) => $.common.selectionCleared, { count: removed }) : "";

  return (
    <div
      className="list-toolbar hide-on-keyboard flex items-center border-b border-border bg-primary-soft px-1 text-xs"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <span role="status" title={notice || label} className="mr-auto truncate pl-1">
        {label} {notice && <span className="selection-notice">{notice}</span>}
      </span>
      {children}
      <IconButton label={t(($) => $.common.clearSelection)} onClick={onCancel}>
        <X />
      </IconButton>
    </div>
  );
}
