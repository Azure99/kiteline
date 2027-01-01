import { useRef, type DOMAttributes, type MouseEvent as ReactMouseEvent } from "react";

// Chromium 111 touch clicks can have detail 0. Keyboard clicks have no pointer type.
export function isPointerClick(event: ReactMouseEvent | MouseEvent): boolean {
  const native: MouseEvent = "nativeEvent" in event ? event.nativeEvent : event;

  return native.detail > 0 || (native instanceof PointerEvent && native.pointerType !== "");
}

export function useRevisionGuard(
  revision: string | undefined,
  setActionCancelled?: (cancelled: boolean) => void,
): Pick<
  DOMAttributes<HTMLElement>,
  "onPointerDownCapture" | "onPointerCancelCapture" | "onKeyDownCapture" | "onClickCapture"
> {
  const pressed = useRef<{ control: HTMLElement; revision?: string }>(undefined);

  return {
    onPointerDownCapture(event) {
      pressed.current = { control: event.currentTarget, revision };
    },
    onPointerCancelCapture() {
      pressed.current = undefined;
    },
    onKeyDownCapture(event) {
      if (event.key !== " " && event.key !== "Enter") {
        return;
      }

      if (event.repeat) {
        event.preventDefault();

        return;
      }

      pressed.current = { control: event.currentTarget, revision };
    },
    onClickCapture(event) {
      const start = pressed.current;

      pressed.current = undefined;

      // A touch click can land on a new control even after the old one unmounts.
      const changed = start
        ? start.control !== event.currentTarget || start.revision !== revision
        : isPointerClick(event);

      setActionCancelled?.(changed);
      if (changed) {
        event.stopPropagation();
      }
    },
  };
}
