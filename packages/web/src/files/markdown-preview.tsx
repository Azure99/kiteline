import { useRead } from "../lib/use-read";
import { useBrowserConnection } from "../devices/use-device-connection-status";
import { deviceDisplayState } from "../devices/device-display-state";
import { deviceFilesResource } from "./read-resource";
import {
  Children,
  createElement,
  createContext,
  isValidElement,
  useEffect,
  useContext,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type AnchorHTMLAttributes,
  type HTMLAttributes,
  type ReactNode,
  type Ref,
  type ReactElement,
} from "react";
import Markdown, { type Components, type ExtraProps } from "react-markdown";
import { useTranslation } from "react-i18next";
import remarkGfm from "remark-gfm";
import rehypeSlug from "rehype-slug";
import { ErrorNotice } from "../components/error-notice";
import { deferredView } from "../components/deferred-view";
import { i18n } from "../i18n";
import { readContent, type DiskImage, type FileTarget } from "./content";
import { showFile } from "./navigation";
import { parentPath } from "./paths";
import { workspacePath } from "../lib/navigation";
import { useMobile } from "../lib/use-mobile";
import type { Draft } from "./drafts";
import { useFileFontSize } from "./font-size";

const MermaidDiagram = deferredView(async () => ({
  default: (await import("./mermaid-diagram")).MermaidDiagram,
}));

function localPath(target: FileTarget, href: string) {
  if (!href || /^[a-z][a-z\d+.-]*:|^\/\//i.test(href) || href.startsWith("#")) {
    return;
  }

  const base = `https://workspace.invalid/${parentPath(target.path).split("/").map(encodeURIComponent).join("/")}/`;

  return decodeURIComponent(new URL(href, base).pathname.slice(1));
}

function FileLink({
  file: target,
  href = "",
  children,
  ...props
}: {
  file: FileTarget;
} & AnchorHTMLAttributes<HTMLAnchorElement>) {
  const { t } = useTranslation();

  if (href.startsWith("#")) {
    return (
      <a {...props} href={`#kiteline-md-${href.slice(1)}`}>
        {children}
      </a>
    );
  }

  let path: string | undefined;

  try {
    path = localPath(target, href);
  } catch {
    return (
      <span role="alert">
        {children} — {t(($) => $.files.invalidMarkdownLink, { href })}
      </span>
    );
  }

  return path === undefined ? (
    <a {...props} href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  ) : (
    <a
      {...props}
      href={workspacePath(target.deviceId, target.workspaceId, "files", {
        file: path,
        folder: parentPath(path),
      })}
      onClick={(event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
          return;
        }

        event.preventDefault();
        showFile({ ...target, path });
      }}
    >
      {children}
    </a>
  );
}

const MarkdownVisible = createContext(false);

type Enqueue = (task: () => Promise<DiskImage>) => Promise<DiskImage>;

function LocalImage({
  target: { deviceId, workspaceId, path },
  alt,
  enqueue,
}: {
  target: FileTarget;
  alt?: string;
  enqueue: Enqueue;
}): ReactElement {
  const { t } = useTranslation();
  const visible = useContext(MarkdownVisible);
  const connection = useBrowserConnection();
  const device = connection.devices?.find((entry) => entry.id === deviceId);
  const deviceState = deviceDisplayState(device, connection.status);
  const [url, setUrl] = useState<string>();
  const [decodeError, setDecodeError] = useState<Error>();

  const { error: readError } = useRead({
    enabled: visible && deviceState.operable,
    resource: deviceFilesResource(deviceId),
    dependencies: [deviceId, workspaceId, path, enqueue, device?.lastSeenAt],
    read: ({ signal }) =>
      enqueue(async () => {
        const content = await readContent({ deviceId, workspaceId, path }, signal);

        if (content.kind !== "image") {
          throw new Error(i18n.t(($) => $.files.unsupportedPreviewImage));
        }

        return content.value;
      }),
    receive(image) {
      setDecodeError(undefined);
      setUrl(URL.createObjectURL(image.blob));
    },
  });

  const error = readError ?? decodeError;

  useEffect(
    () => () => {
      if (url) {
        URL.revokeObjectURL(url);
      }
    },
    [url],
  );

  function renderImagePlaceholder(): ReactElement {
    if (deviceState.status !== "online") {
      return <span role="status">{t(($) => $.common[deviceState.text])}</span>;
    }

    return <span>{alt || path}…</span>;
  }

  return (
    <>
      {!!error && (
        <span role="alert">
          <ErrorNotice error={error} />
        </span>
      )}
      {url ? (
        <img
          src={url}
          alt={alt}
          onError={() => setDecodeError(new Error(t(($) => $.files.imageDecodeFailed)))}
        />
      ) : (
        renderImagePlaceholder()
      )}
    </>
  );
}

function SourceBlock({ node, ...props }: HTMLAttributes<HTMLElement> & ExtraProps) {
  return createElement(node!.tagName, {
    ...props,
    "data-source-line": node!.position?.start.line,
  });
}

export interface MarkdownPreviewHandle {
  rememberPosition(): number | undefined;
}
export function MarkdownPreview({
  target: { deviceId, workspaceId, path },
  text,
  view,
  visible,
  ref,
}: {
  target: FileTarget;
  text: string;
  view: Draft["view"];
  visible: boolean;
  ref?: Ref<MarkdownPreviewHandle>;
}): ReactElement {
  const { t } = useTranslation();
  const fontSize = useFileFontSize(useMobile());
  const articleRef = useRef<HTMLElement>(null);

  function rememberPosition() {
    const article = articleRef.current;

    if (!article) {
      return;
    }

    const viewport = article.getBoundingClientRect();

    if (!viewport.width || !viewport.height) {
      return;
    }

    let nearest: HTMLElement | undefined;
    let distance = Infinity;

    for (const block of article.querySelectorAll<HTMLElement>("[data-source-line]")) {
      const bounds = block.getBoundingClientRect();
      const gap = Math.abs(bounds.top - viewport.top);

      if (bounds.bottom > viewport.top && bounds.top < viewport.bottom && gap < distance) {
        nearest = block;
        distance = gap;
      }
    }

    if (nearest) {
      const line = Number(nearest.dataset.sourceLine);

      view.markdownPosition = {
        line,
        offset: nearest.getBoundingClientRect().top - viewport.top,
      };

      return line;
    }
  }

  useImperativeHandle(ref, () => ({ rememberPosition }));
  const rememberCurrentPosition = useEffectEvent(rememberPosition);

  const restorePosition = useEffectEvent(() => {
    const position = view.markdownPosition;

    if (!position) {
      return;
    }

    const article = articleRef.current!;
    let nearest: HTMLElement | undefined;
    let distance = Infinity;

    for (const block of article.querySelectorAll<HTMLElement>("[data-source-line]")) {
      const gap = Math.abs(Number(block.dataset.sourceLine) - position.line);

      if (gap < distance) {
        nearest = block;
        distance = gap;
      }
    }

    if (nearest) {
      article.scrollTop +=
        nearest.getBoundingClientRect().top - article.getBoundingClientRect().top - position.offset;
    }
  });

  useLayoutEffect(() => {
    // Apply the font after cleanup captured the source-line anchor in the old layout.
    articleRef.current!.style.fontSize = `${fontSize}px`;
    if (!visible) {
      return;
    }

    restorePosition();

    return () => void rememberCurrentPosition();
  }, [visible, fontSize]);

  const components = useMemo<Components>(() => {
    const target = { deviceId, workspaceId, path };
    let pending = Promise.resolve();

    const enqueue: Enqueue = (task) => {
      const next = pending.then(task);

      pending = next.then(
        () => undefined,
        () => undefined,
      );

      return next;
    };

    return {
      p: SourceBlock,
      h1: SourceBlock,
      h2: SourceBlock,
      h3: SourceBlock,
      h4: SourceBlock,
      h5: SourceBlock,
      h6: SourceBlock,
      li: SourceBlock,
      tr: SourceBlock,
      pre: ({ node, children, ...props }) => {
        const child = Children.toArray(children)[0];

        return isValidElement<{ className?: string; children: ReactNode }>(child) &&
          child.props.className === "language-mermaid" ? (
          <div className="my-4" data-source-line={node!.position?.start.line}>
            <MermaidDiagram
              key={String(child.props.children)}
              text={String(child.props.children)}
            />
          </div>
        ) : (
          <SourceBlock node={node} {...props}>
            {children}
          </SourceBlock>
        );
      },
      a: ({ node, ...props }) =>
        "dataFootnoteRef" in node!.properties || "dataFootnoteBackref" in node!.properties ? (
          <a {...props} />
        ) : (
          <FileLink file={target} {...props} />
        ),
      img: ({ src, alt }) => {
        const href = typeof src === "string" ? src : "";
        let path: string | undefined;

        try {
          path = localPath(target, href);
        } catch {
          return (
            <span role="alert">
              {alt} — {t(($) => $.files.invalidMarkdownImage, { href })}
            </span>
          );
        }

        return path === undefined ? (
          <FileLink file={target} href={href}>
            {alt || href} ↗
          </FileLink>
        ) : (
          <LocalImage key={path} target={{ ...target, path }} alt={alt} enqueue={enqueue} />
        );
      },
    };
  }, [deviceId, workspaceId, path, t]);

  return (
    <article
      ref={articleRef}
      className="markdown-preview scroll-area min-h-0 flex-1 overflow-auto p-5"
      aria-label={t(($) => $.files.markdownPreview)}
      onScroll={rememberPosition}
    >
      <MarkdownVisible value={visible}>
        <Markdown
          remarkPlugins={[remarkGfm]}
          remarkRehypeOptions={{
            footnoteLabel: t(($) => $.files.footnotes),
            footnoteBackLabel: t(($) => $.files.backToReference),
          }}
          rehypePlugins={[[rehypeSlug, { prefix: "kiteline-md-" }]]}
          components={components}
        >
          {text}
        </Markdown>
      </MarkdownVisible>
    </article>
  );
}
