import { useRef, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../components/ui/button";
import type { DiskText } from "./content";
import { ReadOnlyReader, type ReadOnlyReaderHandle } from "./read-only-reader";

export function DiskReader({
  disk,
  draftText,
}: {
  disk: DiskText;
  draftText: string;
}): ReactElement {
  const { t } = useTranslation();
  const reader = useRef<ReadOnlyReaderHandle>(null);

  return (
    <section className="flex min-h-[206px] min-w-0 flex-1 flex-col overflow-hidden rounded border border-border max-desk:min-h-[302px]">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-2 py-1">
        <span className="text-xs">
          {disk.text === draftText ? t(($) => $.files.sameText) : t(($) => $.files.diffLegend)}
        </span>
        <Button variant="outline" onClick={() => reader.current?.openSearch()}>
          {t(($) => $.files.findInDraft)}
        </Button>
      </div>
      <ReadOnlyReader
        ref={reader}
        text={draftText}
        originalText={disk.text}
        path={disk.target.path}
        label={t(($) => $.files.draftComparison)}
      />
    </section>
  );
}
