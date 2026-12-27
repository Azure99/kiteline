import { useTranslation } from "react-i18next";
import { useState, type ReactNode, type ReactElement } from "react";
import { Check, ChevronDown, Plus, RefreshCw, SquareTerminal } from "lucide-react";
import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import type { EndedSession, SessionRow, Shortcut, TerminalReport } from "@kiteline/shared/protocol";
import { Button } from "../components/ui/button";
import { IconButton } from "../components/icon-button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../components/ui/menu";
import { members, type TerminalGroup } from "./groups";
import { ShortcutIcon } from "./shortcut-icon";
import { terminalPreview } from "../devices/workspace-status";
import { ReportMark, ReportSummary } from "./reports";

export type SessionPickerVariant = "icon" | "current" | "label";

export function SessionPicker({
  variant,
  sessions,
  selected,
  groups,
  retained,
  ended,
  reported,
  name,
  refreshDisabled,
  onRefresh,
  onSelect,
  onSelectionComplete,
  objectMenu,
  onShowGroup,
}: {
  variant: SessionPickerVariant;
  sessions: SessionRow[];
  selected?: string;
  groups: TerminalGroup[];
  retained: string[];
  ended: ReadonlyMap<string, EndedSession>;
  reported(id: string): boolean;
  name(id: string): string;
  refreshDisabled: boolean;
  onRefresh(): void;
  onSelect(id: string): void;
  onSelectionComplete(): void;
  objectMenu(id: string): ReactNode;
  onShowGroup?(id: string, shown: boolean): void;
}): ReactElement {
  const { t } = useTranslation();
  const [selectionMade, setSelectionMade] = useState(false);
  const available = new Set([...sessions.map((session) => session.id), ...retained]);
  const grouped = new Set(groups.flatMap(members));
  const other = [...available].filter((id) => !grouped.has(id));
  const label = t(($) => $.terminal.selectSession);
  // Another session needs attention even when its tab is not visible.
  const elsewhere = sessions.some((session) => session.id !== selected && reported(session.id));

  function item(id: string): ReactElement {
    const session = sessions.find((value) => value.id === id);

    const report: TerminalReport | undefined =
      session && session.state !== "ended" ? terminalPreview(session) : undefined;

    let registration: string | undefined;

    if (session?.state === "ended") {
      registration = t(($) => $.terminal.cleanupPending);
    } else if (session?.state === "starting") {
      registration = t(($) => $.terminal.starting);
    } else if (ended.has(id)) {
      registration = t(($) => $.terminal.ended);
    }

    return (
      <div key={id} className="session-picker-row" role="none">
        <MenuItem
          aria-current={id === selected ? "true" : undefined}
          onClick={() => {
            setSelectionMade(true);
            onSelect(id);
          }}
        >
          <SquareTerminal />
          <span className="flex min-w-0 flex-1 flex-col">
            <span
              className="max-w-60 truncate max-desk:break-all max-desk:whitespace-normal"
              title={name(id)}
            >
              {name(id)}
            </span>
            {report && <ReportSummary report={report} />}
          </span>
          {reported(id) && <ReportMark />}
          {registration && <span className="text-xs text-muted-foreground">{registration}</span>}
          {id === selected && <Check />}
        </MenuItem>
        {objectMenu(id)}
      </div>
    );
  }

  let trigger: ReactElement;

  if (variant === "label") {
    trigger = <Button variant="outline" aria-label={label} />;
  } else if (variant === "current") {
    trigger = <Button variant="ghost" className="min-w-0 max-w-[45%] shrink" aria-label={label} />;
  } else {
    trigger = <IconButton label={label} className="relative" />;
  }

  return (
    <Menu
      onOpenChange={(open) => {
        if (open) {
          setSelectionMade(false);
        }
      }}
      onOpenChangeComplete={(open) => {
        if (!open && selectionMade) {
          onSelectionComplete();
        }
      }}
    >
      <MenuTrigger render={trigger}>
        <SquareTerminal />
        {elsewhere && variant === "icon" && (
          <span className="absolute top-1 right-1 flex">
            <ReportMark />
          </span>
        )}
        {variant === "label" && label}
        {variant === "current" && (
          <>
            <span className="truncate">
              {selected ? name(selected) : t(($) => $.common.terminal)}
            </span>
            {elsewhere && <ReportMark />}
            <ChevronDown />
          </>
        )}
      </MenuTrigger>
      {/* A boolean lets Base UI preserve focus that has moved outside the menu. */}
      <MenuContent finalFocus={!selectionMade}>
        {groups.map((group, index) => (
          <div
            key={group.id}
            role="group"
            aria-label={t(($) => $.terminal.group, { number: index + 1 })}
          >
            {onShowGroup && (
              <MenuPrimitive.CheckboxItem
                checked={!group.hidden}
                onCheckedChange={(shown) => onShowGroup(group.id, shown)}
                className="flex min-h-8 items-center gap-2 rounded px-2 py-1.5 text-xs text-muted-foreground outline-none data-highlighted:bg-muted"
              >
                <span className="size-4 shrink-0">
                  <MenuPrimitive.CheckboxItemIndicator>
                    <Check size={16} />
                  </MenuPrimitive.CheckboxItemIndicator>
                </span>
                {t(($) => $.terminal.showGroup, { number: index + 1 })}
              </MenuPrimitive.CheckboxItem>
            )}
            {members(group)
              .filter((id) => available.has(id))
              .map(item)}
          </div>
        ))}
        {other.length > 0 && groups.length > 0 && <div className="my-1 border-t border-border" />}
        {other.map(item)}
        {!available.size && <MenuItem disabled>{t(($) => $.terminal.noSessions)}</MenuItem>}
        <div className="my-1 border-t border-border" />
        <MenuItem disabled={refreshDisabled} onClick={onRefresh}>
          <RefreshCw />
          {t(($) => $.terminal.refreshSessions)}
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

export function NewSessionButtons({
  shortcuts,
  disabled,
  onCreate,
  showLabel = false,
}: {
  shortcuts: Shortcut[];
  disabled: boolean;
  onCreate(shortcutId?: string): void;
  showLabel?: boolean;
}) {
  const { t } = useTranslation();

  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            variant={showLabel ? "outline" : "ghost"}
            size={showLabel ? "default" : "icon"}
            aria-label={t(($) => $.terminal.new)}
            disabled={disabled}
          />
        }
      >
        <Plus />
        {showLabel && t(($) => $.terminal.new)}
      </MenuTrigger>
      <MenuContent>
        <MenuItem onClick={() => onCreate()}>
          <SquareTerminal />
          Shell
        </MenuItem>
        {shortcuts.map((shortcut) => (
          <MenuItem key={shortcut.id} onClick={() => onCreate(shortcut.id)}>
            <ShortcutIcon icon={shortcut.icon} />
            {shortcut.name}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}
