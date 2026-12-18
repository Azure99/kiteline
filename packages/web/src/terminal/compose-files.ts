import type { ComposeDraft } from "./compose-drafts";
import type { Uploads } from "../files/uploads";
import { deviceAbsolutePath } from "../files/paths";

export function startComposeUpload({
  draft,
  uploads,
  workspacePath,
  files,
  label,
}: {
  draft: ComposeDraft;
  uploads: Uploads;
  workspacePath: string;
  files: File[];
  label: string;
}): Promise<void> {
  const { deviceId, workspaceId, sessionId } = draft.target;

  const id = uploads.add(
    { deviceId, workspaceId, files, label },
    {
      purpose: "attachment",
      compose: {
        sessionId,
        isComposeVisible: () => draft.isComposeVisible(),
        onComplete: (results) => {
          const paths = results.map((result) => deviceAbsolutePath(workspacePath, result.path));

          insertAttachments(draft, paths);
        },
      },
    },
  );

  return uploads.run(id);
}

export function insertAttachments(draft: ComposeDraft, paths: string[]): void {
  if (!paths.length) {
    return;
  }

  const { text, sending, open } = draft.snapshot();
  const position = open && !sending ? draft.selection[1] : text.length;
  const before = position === 0 || /\s/.test(text[position - 1]!) ? "" : " ";
  const existingSpace = text[position] === " " || text[position] === "\t";
  const inserted = before + paths.join(" ") + (existingSpace ? "" : " ");
  const caret = position + inserted.length + (existingSpace ? 1 : 0);

  draft.setText(text.slice(0, position) + inserted + text.slice(position), [caret, caret]);
}
