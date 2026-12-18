interface PasteData {
  files: ArrayLike<File>;
  getData(type: string): string;
}

export interface DropData {
  files: ArrayLike<File>;
  items: ArrayLike<{ webkitGetAsEntry(): { isDirectory: boolean } | null }>;
  types: readonly string[];
}
export type DroppedFiles =
  | { kind: "text" }
  | { kind: "directory" }
  | { kind: "files"; files: File[] };

export function pastedFiles(data: PasteData): File[] | undefined {
  if (!data.files.length || data.getData("text/plain")) {
    return;
  }

  return Array.from(data.files);
}

export function hasFiles(data: Pick<DropData, "types">): boolean {
  return data.types.includes("Files");
}

export function droppedFiles(data: DropData): DroppedFiles {
  if (!hasFiles(data)) {
    return { kind: "text" };
  }

  if (Array.from(data.items).some((item) => item.webkitGetAsEntry()?.isDirectory)) {
    return { kind: "directory" };
  }

  return { kind: "files", files: Array.from(data.files) };
}

export function preventFileNavigation(): () => void {
  const prevent = (event: DragEvent): void => {
    if (event.dataTransfer && hasFiles(event.dataTransfer)) {
      event.preventDefault();
    }
  };

  window.addEventListener("dragover", prevent, { capture: true });
  window.addEventListener("drop", prevent, { capture: true });

  return () => {
    window.removeEventListener("dragover", prevent, { capture: true });
    window.removeEventListener("drop", prevent, { capture: true });
  };
}
