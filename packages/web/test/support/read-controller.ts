import { ReadController, type ReadHandle, type ReadOptions } from "../../src/lib/read-controller";

export interface ReadControllerFixture {
  controller: ReadController;
  register<T>(options: ReadOptions<T>): ReadHandle;
  recover(): void;
  firstConnection(): void;
  hide(): void;
  show(): void;
  setVisible(visible: boolean): void;
  dispose(): void;
}

export function createReadControllerFixture(
  options: { confirmConnection?(signal: AbortSignal): Promise<boolean> } = {},
): ReadControllerFixture {
  const events = new EventTarget();
  const handles = new Set<ReadHandle>();
  let visible = true;

  const controller = new ReadController({
    visible: () => visible,
    subscribe(recovered, visibility) {
      events.addEventListener("recovered", recovered);
      events.addEventListener("visible", visibility);

      return () => {
        events.removeEventListener("recovered", recovered);
        events.removeEventListener("visible", visibility);
      };
    },
    confirmConnection: options.confirmConnection,
  });

  function setVisible(value: boolean): void {
    visible = value;
    events.dispatchEvent(new Event("visible"));
  }

  return {
    controller,
    register<T>(read: ReadOptions<T>): ReadHandle {
      const handle = controller.register(read);

      handles.add(handle);

      return handle;
    },
    recover: () => events.dispatchEvent(new Event("recovered")),
    firstConnection: () =>
      events.dispatchEvent(new CustomEvent("recovered", { detail: { initial: true } })),
    hide: () => setVisible(false),
    show: () => setVisible(true),
    setVisible,
    dispose(): void {
      for (const handle of handles) {
        handle.detach();
      }

      handles.clear();
    },
  };
}
