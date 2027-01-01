import { createContext, useContext, type ReactElement, type RefObject } from "react";
import { Menu as Primitive } from "@base-ui/react/menu";
import { Check } from "lucide-react";

export const MenuContainer = createContext<RefObject<HTMLElement | null> | undefined>(undefined);
export const Menu = Primitive.Root;
export const createMenuHandle = Primitive.createHandle;
export const MenuTrigger = Primitive.Trigger;
export const MenuRadioGroup = Primitive.RadioGroup;
export function MenuCheckboxItem({ children, ...props }: Primitive.CheckboxItem.Props) {
  return (
    <Primitive.CheckboxItem
      className="flex min-h-8 cursor-default items-center gap-2 rounded px-2 py-1.5 text-sm outline-none data-highlighted:bg-muted data-disabled:opacity-40 max-desk:min-h-11"
      {...props}
    >
      <span className="size-4 shrink-0">
        <Primitive.CheckboxItemIndicator>
          <Check size={16} />
        </Primitive.CheckboxItemIndicator>
      </span>
      {children}
    </Primitive.CheckboxItem>
  );
}

export function MenuRadioItem({ children, ...props }: Primitive.RadioItem.Props) {
  return (
    <Primitive.RadioItem
      className="flex min-h-8 cursor-default items-center gap-2 rounded px-2 py-1.5 text-sm outline-none data-highlighted:bg-muted max-desk:min-h-11"
      {...props}
    >
      <span className="size-4 shrink-0">
        <Primitive.RadioItemIndicator>
          <Check size={16} />
        </Primitive.RadioItemIndicator>
      </span>
      {children}
    </Primitive.RadioItem>
  );
}

export function MenuContent({
  children,
  portalClassName,
  ...props
}: Primitive.Popup.Props & { portalClassName?: string }): ReactElement {
  return (
    <Primitive.Portal container={useContext(MenuContainer)} className={portalClassName}>
      <Primitive.Positioner sideOffset={4} align="end" className="z-50">
        <MenuPopup {...props}>{children}</MenuPopup>
      </Primitive.Positioner>
    </Primitive.Portal>
  );
}

export function MenuPopup(props: Primitive.Popup.Props) {
  return (
    <Primitive.Popup
      className="menu-content max-h-[var(--available-height)] min-w-40 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-md border border-border bg-background p-1 shadow-lg outline-none"
      {...props}
    />
  );
}

export function MenuItem(props: Primitive.Item.Props) {
  return (
    <Primitive.Item
      className="flex min-h-8 cursor-default items-center gap-2 rounded px-2 py-1.5 text-sm outline-none data-highlighted:bg-muted data-disabled:opacity-40 max-desk:min-h-11 [&_svg]:size-4"
      {...props}
    />
  );
}
