import { createContext, useContext, useRef, type ReactElement, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { MenuContainer } from "./ui/menu";

// When a menu moves focus outside the non-modal panel, Chromium 111 can leave its
// controls out of the Tab order after Escape. Keep the popup in the panel's portal.
export function ToolRegion({
  className,
  children,
}: {
  className: string;
  children: ReactNode;
}): ReactElement {
  const container = useRef<HTMLDivElement>(null);

  return (
    <MenuContainer value={container}>
      <div className={className} ref={container}>
        {children}
      </div>
    </MenuContainer>
  );
}

const Regions = createContext<{ header: HTMLDivElement | null; sidebar: HTMLDivElement | null }>({
  header: null,
  sidebar: null,
});

export function ToolLayout({
  header,
  sidebar,
  children,
}: {
  header: HTMLDivElement | null;
  sidebar: HTMLDivElement | null;
  children: ReactNode;
}) {
  return <Regions value={{ header, sidebar }}>{children}</Regions>;
}

export function ToolHeader({ children }: { children: ReactNode }) {
  const { header } = useContext(Regions);

  return header
    ? createPortal(<ToolRegion className="flex flex-col">{children}</ToolRegion>, header)
    : null;
}

export function ToolSidebar({ visible, children }: { visible: boolean; children: ReactNode }) {
  const { sidebar } = useContext(Regions);

  return sidebar
    ? createPortal(
        <ToolRegion className={visible ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
          {children}
        </ToolRegion>,
        sidebar,
      )
    : null;
}
