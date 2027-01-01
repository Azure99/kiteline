import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  chromium,
  type APIResponse,
  type Browser,
  type CDPSession,
  type Dialog,
  type ElementHandle,
  type JSHandle,
  type LaunchOptions,
  type Locator,
  type Page,
  type Request,
  type Response as PlaywrightResponse,
  type Route,
  type ViewportSize,
} from "playwright-core";
import { assert, expect, onTestFinished, test, vi, type TestContext } from "vitest";
import { Agent } from "../../packages/agent/src/agent.js";
import { agentLimits } from "../../packages/agent/src/limits.js";
import { testConfig } from "../../packages/agent/test/support/config.js";
import { gitRepoFixture, isolateGitEnvironment } from "../../packages/agent/test/support/git.js";
import { serverFixture } from "../../packages/server/test/fixture.js";
import {
  isGitWriteMethod,
  type GitDiff,
  type GitWriteMethod,
  type Reply,
  type Session,
  type Workspace,
} from "../../packages/shared/src/protocol/index.js";
import { en } from "../../packages/web/src/i18n/en.js";

type GitCommand = Awaited<ReturnType<typeof gitRepoFixture>>;

const phoneViewport: ViewportSize = { width: 390, height: 844 };

interface Workbench {
  agent: Agent;
  deviceId: string;
  directory: string;
  page: Page;
  workspaceId: string;
}

async function startWorkbench(options: LaunchOptions = {}): Promise<Workbench> {
  const server = await serverFixture({ webDir: resolve("packages/web/dist") });

  onTestFinished(server.close);
  const root = await isolateGitEnvironment();

  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  const config = testConfig(root);
  const directory = join(root, "project");

  await mkdir(directory);
  await mkdir(config.runDir);

  const identity = server.store.bind(server.store.newBinding().code, "Browser test");
  const agent = new Agent(config, { ...identity, server: server.origin });

  onTestFinished(() => agent.close());
  const workspace = await agent.metadata.add(directory);

  await agent.start();
  await expect.poll(() => server.app.connections.devices()[0]?.status).toBe("online");

  const executablePath = process.env.KITELINE_BROWSER;

  const browser: Browser = await chromium.launch({
    ...options,
    ...(executablePath ? { executablePath } : { channel: "chrome" }),
  });

  onTestFinished(() => browser.close());

  const page = await browser.newPage({
    locale: "en-US",
    baseURL: `${server.origin}/devices/${identity.deviceId}/workspaces/${workspace.id}/`,
  });

  page.setDefaultTimeout(10_000);

  await page.request.post("/api/setup", {
    failOnStatusCode: true,
    headers: { origin: server.origin },
    data: { setupToken: server.store.ensureSetupToken(), password: randomUUID() },
  });

  return { agent, deviceId: identity.deviceId, directory, page, workspaceId: workspace.id };
}

async function openTerminal(
  { agent, page, workspaceId }: Workbench,
  signal: AbortSignal,
): Promise<Locator> {
  const original = await agent.sessions.create(
    { workspaceId, command: "printf 'Original pane'; exec cat" },
    signal,
  );

  await page.goto(`terminal?session=${original.id}`);
  const pane = page.locator(".terminal-canvas").filter({ hasText: "Original pane" });

  await pane.click();

  return pane;
}

async function openTerminalFromNotification(
  { page, deviceId, workspaceId }: Workbench,
  sessionId: string,
): Promise<void> {
  // Replay the worker message while the browser has yet to restore the window.
  await page.evaluate((): boolean => window.dispatchEvent(new PageTransitionEvent("pagehide")));

  await page.evaluate(
    (report: { deviceId: string; workspaceId: string; sessionId: string }): void => {
      navigator.serviceWorker.dispatchEvent(
        new MessageEvent("message", { data: { type: "open-terminal", report } }),
      );
    },
    { deviceId, workspaceId, sessionId },
  );
}

for (const previousFocus of ["pane", "menu", "composer"] as const) {
  test(`a notification releases the old ${previousFocus} before input goes to the target`, async ({
    signal,
  }: TestContext): Promise<void> => {
    const workbench: Workbench = await startWorkbench();
    const { agent, page, workspaceId, directory }: Workbench = workbench;

    const original: Session = await agent.sessions.create(
      {
        workspaceId,
        name: "Original",
        command: "stty raw -echo && printf 'Original ready' && exec cat > original-input",
      },
      signal,
    );

    const target: Session = await agent.sessions.create(
      {
        workspaceId,
        name: "Requested",
        command: "stty raw -echo && printf 'Requested ready' && exec cat > requested-input",
      },
      signal,
    );

    await page.goto(`terminal?session=${original.id}`);
    await page.getByRole("button", { name: en.terminal.selectSession }).click();
    await page.getByRole("menuitem", { name: "Actions for Requested", exact: true }).click();
    await page.getByRole("menuitem", { name: "Move to group 1" }).click();
    await page.locator(".terminal-canvas").filter({ hasText: "Requested ready" }).waitFor();
    await page.locator(".terminal-canvas").filter({ hasText: "Original ready" }).click();

    const draft: Locator = page.getByRole("textbox", { name: /^Draft for Original/ });
    const message: string = "Wait for the review";

    if (previousFocus === "composer") {
      await page.keyboard.press("Control+Shift+Enter");
      await draft.fill(message);
    } else if (previousFocus === "menu") {
      await page.getByRole("button", { name: en.terminal.selectSession }).click();
      await page.getByRole("menuitem", { name: "Original", exact: true }).focus();
    }

    await openTerminalFromNotification(workbench, target.id);
    await page.getByRole("button", { name: "Requested", exact: true, pressed: true }).waitFor();

    if (previousFocus === "menu") {
      await page.keyboard.press("Space");
    } else {
      await page.evaluate((): void => {
        document.activeElement?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      });
    }

    await page.evaluate((): boolean => window.dispatchEvent(new PageTransitionEvent("pageshow")));

    if (previousFocus === "composer") {
      await page.keyboard.press("Control+Enter");
      expect(await draft.inputValue()).toBe(message);
      await page.locator(".terminal-canvas").filter({ hasText: "Requested ready" }).click();
    }

    await page.locator(".xterm textarea:focus").waitFor({ state: "attached" });
    await page.keyboard.type("answer");
    await page.keyboard.press("Control+a");

    const received = (): Promise<string> => readFile(join(directory, "requested-input"), "utf8");

    await expect.poll(received).toBe("answer\x01");
    expect(await readFile(join(directory, "original-input"), "utf8")).toBe("");
  });
}

test("a notification for the current terminal keeps the draft insertion point", async ({
  signal,
}: TestContext): Promise<void> => {
  const workbench: Workbench = await startWorkbench();
  const { page }: Workbench = workbench;

  await openTerminal(workbench, signal);
  const sessionId: string | null = new URL(page.url()).searchParams.get("session");

  assert.isNotNull(sessionId);
  await page.keyboard.press("Control+Shift+Enter");
  const draft: Locator = page.getByRole("textbox", { name: /^Draft for / });

  await draft.fill("Ready?");
  await page.keyboard.press("ArrowLeft");
  await openTerminalFromNotification(workbench, sessionId);
  await page.evaluate((): boolean => window.dispatchEvent(new PageTransitionEvent("pageshow")));
  await page.keyboard.type(" for review");
  expect(await draft.inputValue()).toBe("Ready for review?");
});

test("typing while a notification opens a terminal leaves the commit draft unchanged", async ({
  signal,
}: TestContext): Promise<void> => {
  const workbench: Workbench = await startWorkbench();
  const { agent, page, workspaceId, directory }: Workbench = workbench;
  const target: Session = await agent.sessions.create({ workspaceId, command: "exec cat" }, signal);
  const git: GitCommand = await gitRepoFixture(directory);

  await writeFile(join(directory, "abstract.txt"), "Summary\n");
  await git("add", "abstract.txt");
  await page.goto("git");
  const message: Locator = page.getByPlaceholder(en.git.commitPlaceholder);
  const draft: string = "Add the abstract";

  await message.pressSequentially(draft);
  await openTerminalFromNotification(workbench, target.id);
  await page.keyboard.type("xy");
  await page.evaluate((): boolean => window.dispatchEvent(new PageTransitionEvent("pageshow")));
  await page.locator(".xterm textarea:focus").waitFor({ state: "attached" });
  expect(await message.inputValue()).toBe(draft);
});

async function sendAndHoldReceipt(page: Page, button: Locator): Promise<() => Promise<void>> {
  let release: (() => Promise<void>) | undefined;

  await page.route(
    "**/api/devices/*/rpc*",
    async (route: Route, request: Request): Promise<void> => {
      const { method }: { method: string } = request.postDataJSON();

      if (method === "sessions.send" && !release) {
        const response: APIResponse = await route.fetch();

        release = (): Promise<void> => route.fulfill({ response });

        return;
      }

      await route.continue();
    },
  );

  await button.click();
  await expect.poll((): boolean => !!release).toBe(true);
  assert.isDefined(release);

  return release;
}

interface RecordingComposer {
  page: Page;
  draft: Locator;
  send: Locator;
  insert: Locator;
  received(): Promise<string>;
}

async function openRecordingComposer(
  signal: AbortSignal,
  layout: "desktop" | "phone",
): Promise<RecordingComposer> {
  const { page, agent, workspaceId, directory }: Workbench = await startWorkbench();

  if (layout === "phone") {
    await page.setViewportSize(phoneViewport);
  }

  const terminal: Session = await agent.sessions.create(
    {
      workspaceId,
      name: "Book index",
      command: "stty raw -echo && printf 'Ready' && exec cat > received",
    },
    signal,
  );

  await page.goto(`terminal?session=${terminal.id}`);
  await page.locator(".terminal-canvas").filter({ hasText: "Ready" }).click();
  await page.keyboard.press("Control+Shift+Enter");

  return {
    page,
    draft: page.getByRole("textbox", { name: /^Draft for / }),
    send: page.getByRole("button", { name: en.terminal.composeSend, exact: true }),
    insert: page.getByRole("button", { name: en.terminal.composeInsert, exact: true }),
    received: (): Promise<string> => readFile(join(directory, "received"), "utf8"),
  };
}

test("typing after a click on Send goes back to the terminal", async ({
  signal,
}: TestContext): Promise<void> => {
  const { page, draft, send, received }: RecordingComposer = await openRecordingComposer(
    signal,
    "desktop",
  );

  const message: string = "Find references";

  await draft.fill(message);
  await send.click();
  await draft.waitFor({ state: "hidden" });
  await page.keyboard.type("next");
  await expect.poll(received).toBe(message + "\rnext");
});

test("holding Send across a receipt cannot send the next draft", async ({
  signal,
}: TestContext): Promise<void> => {
  const { page, draft, send, insert, received }: RecordingComposer = await openRecordingComposer(
    signal,
    "desktop",
  );

  const first: string = "Read the notes";
  const next: string = "still writing";

  await draft.fill(first);
  const release: () => Promise<void> = await sendAndHoldReceipt(page, send);

  await draft.fill(first + next);
  expect(await send.isDisabled()).toBe(true);
  const center: Point = await readCenter(send);

  await page.mouse.move(center.x, center.y);
  await page.mouse.down();
  await release();
  await expect.poll((): Promise<boolean> => send.isEnabled()).toBe(true);
  await page.mouse.up();

  await insert.click();
  await draft.waitFor({ state: "hidden" });
  await page.keyboard.type("!");
  await expect.poll(received).toBe(first + "\r" + next + "!");
});

test("a phone Insert press cannot carry over to desktop paste rules", async ({
  signal,
}: TestContext): Promise<void> => {
  const { page, draft, insert, send, received }: RecordingComposer = await openRecordingComposer(
    signal,
    "phone",
  );

  const text: string = "Read the notes\nWrite a review";

  await draft.fill(text);
  await insert.focus();
  await page.keyboard.down("Space");
  await page.setViewportSize({ width: 1280, height: 800 });
  await send.waitFor();
  await page.keyboard.up("Space");

  await draft.press("Escape");
  await page.keyboard.type("next");
  await expect.poll(received).toBe("next");

  await page.keyboard.press("Control+Shift+Enter");
  await draft.waitFor();
  expect(await draft.inputValue()).toBe(text);
});

test("a late send receipt keeps typing in the terminal search field", async ({
  signal,
}: TestContext): Promise<void> => {
  const { page, draft, send, received }: RecordingComposer = await openRecordingComposer(
    signal,
    "desktop",
  );

  const text: string = "Find references";

  await draft.fill(text);
  const release: () => Promise<void> = await sendAndHoldReceipt(page, send);

  await expect.poll(received).toBe(text + "\r");
  await page.getByRole("button", { name: en.terminal.regionActions }).click();
  await page.getByRole("menuitem", { name: en.terminal.search, exact: true }).click();

  const search: Locator = page.getByRole("textbox", {
    name: `${en.terminal.search} · Book index`,
    exact: true,
  });

  await search.pressSequentially("Sa");
  await release();
  await draft.waitFor({ state: "hidden" });
  await page.keyboard.type("x");
  expect(await search.inputValue()).toBe("Sax");
  expect(await received()).toBe(text + "\r");
});

test("splitting right fits the original terminal into its narrower pane", async ({
  signal,
}): Promise<void> => {
  const workbench = await startWorkbench();
  const { page } = workbench;
  const pane = await openTerminal(workbench, signal);
  const width = (): Promise<number> => pane.evaluate((element) => element.clientWidth);
  const fullWidth = await width();

  await page.getByRole("button", { name: en.terminal.regionActions }).click();
  await page.getByRole("menuitem", { name: en.terminal.splitRight }).click();
  await expect.poll(width).toBeLessThan(fullWidth);

  const overflow = (): Promise<number> =>
    pane.evaluate((element) => element.scrollWidth - element.clientWidth);

  await expect.poll(overflow, { message: "pixels clipped from the original terminal" }).toBe(0);
});

// Identical text can still cost a full render without any DOM mutations.
// React replaces a row's props on each render. Fail visibly if that signal disappears.
function observeRows(selector: string): () => number {
  const rows = document.querySelectorAll(selector);

  if (!rows.length) {
    throw new Error("No rows to observe");
  }

  const redrawn = Array.from(rows, (row) => {
    const key = Object.keys(row).find((name) => name.startsWith("__reactProps$"));

    if (!key) {
      throw new Error("React row props unavailable for the render check");
    }

    const props: unknown = Reflect.get(row, key);

    return (): boolean => !row.isConnected || Reflect.get(row, key) !== props;
  });

  return (): number => redrawn.filter((changed) => changed()).length;
}

test("typing does not redraw diff rows and updating keeps the unfinished comment", async (): Promise<void> => {
  const { page, directory } = await startWorkbench();
  const git = await gitRepoFixture(directory);
  const filename = "chapters.txt";
  const path = join(directory, filename);
  const lineCount = 60;

  const chapters = (status: string): string =>
    Array.from({ length: lineCount }, (_, index) => `Chapter ${index + 1} is ${status}.\n`).join(
      "",
    );

  await writeFile(path, chapters("pending"));
  await git("add", filename);
  await git("commit", "-m", "Describe each chapter");
  await writeFile(path, chapters("complete"));
  await page.goto("git");
  await page.getByText(filename, { exact: true }).click();
  // Wait for asynchronous inline highlighting before observing the rows.
  const changed = page.locator(".diff-code-insert:has(.inline-edit)");

  await changed.filter({ hasText: "Chapter 1 is complete." }).click();
  await page.getByRole("button", { name: en.git.comment, exact: true }).click();
  const editor = page.getByRole("textbox", { name: en.git.comment });

  await editor.pressSequentially("Check");

  const redrawnRows = await page.evaluateHandle(observeRows, ".diff-line");

  await editor.pressSequentially(" the wording");
  const redrawn = await redrawnRows.evaluate((count) => count());

  expect.soft(redrawn, "diff rows redrawn while typing").toBe(0);

  await writeFile(path, "Revised chapter list.\n");
  await page.getByRole("button", { name: en.git.updateReview }).click();
  await page.getByText("Revised chapter list.").waitFor();
  expect(await editor.inputValue()).toBe("Check the wording");
});

test.each([
  { source: "history", layout: "unified" },
  { source: "history", layout: "split" },
  { source: "worktree", layout: "unified" },
  { source: "worktree", layout: "split" },
])(
  "dragging and selecting all reveal later $source files in $layout view",
  async ({ source, layout }): Promise<void> => {
    const { page, directory }: Workbench = await startWorkbench();
    const git: GitCommand = await gitRepoFixture(directory);
    // Leave at least five unopened chapters beyond the first screen in either layout.
    const chapterCount: number = 12;
    const paragraphsPerChapter: number = 6;
    const filename = (chapter: number): string => `chapter-${String(chapter).padStart(2, "0")}.txt`;

    for (const version of ["draft", "approved"]) {
      for (let chapter = 1; chapter <= chapterCount; chapter++) {
        const text: string = `Chapter ${chapter} is ${version}.\n`.repeat(paragraphsPerChapter);

        await writeFile(join(directory, filename(chapter)), text);
      }

      if (version === "draft" || source === "history") {
        await git("add", ".");
        await git("commit", "-m", `Manuscript ${version}`);
      }
    }

    await page.goto("git");
    if (source === "history") {
      await page.getByRole("button", { name: /^Manuscript approved/ }).click();
    } else {
      await page.getByText(filename(1), { exact: true }).click();
    }

    const review: Locator = page.getByRole("region", { name: en.git.diffRegion });
    const viewport: Locator = review.locator(".scroll-area").first();

    if (layout === "split") {
      await review.getByRole("button", { name: /switch to Split/ }).click();
    }

    const code: Locator = review.locator(`.diff-${layout} .diff-code`);
    const firstChapter: string = "Chapter 1 is approved.";
    const opening: Locator = code.filter({ hasText: firstChapter }).first();
    const lastChapter: string = `Chapter ${chapterCount} is approved.`;

    const selection = (): Promise<string | undefined> =>
      page.evaluate(() => window.getSelection()?.toString());

    await opening.hover();
    expect(await code.filter({ hasText: lastChapter }).count()).toBe(0);

    const start: Point = await readCenter(opening);

    const lastPixel: number = await viewport.evaluate(
      (view) => view.getBoundingClientRect().bottom - 1,
    );

    await page.mouse.down();
    await page.mouse.move(start.x, lastPixel);

    await expect
      .poll(() =>
        viewport.evaluate((view) => view.scrollHeight - view.scrollTop - view.clientHeight),
      )
      .toBe(0);

    await expect.poll(selection).toContain(lastChapter);

    const selected: string | undefined = await selection();

    await page.mouse.up();
    expect(await selection()).toBe(selected);

    if (source === "worktree") {
      const message: Locator = page.getByRole("textbox", { name: /Message for / });

      await page.keyboard.press("ControlOrMeta+c");
      await message.press("ControlOrMeta+v");
      const pasted: string = await message.inputValue();

      expect(pasted).toContain(lastChapter);
      expect(pasted).not.toContain(filename(1));
      expect(pasted).not.toContain(filename(chapterCount));
    }

    const distance: number = await viewport.evaluate((view) => view.scrollHeight);

    await page.mouse.wheel(0, -distance);
    await opening.click();
    await page.keyboard.press("ControlOrMeta+a");
    expect(await selection()).toContain(firstChapter);
    await page.mouse.wheel(0, distance);
    await expect.poll(selection).toContain(lastChapter);
  },
);

const chapterName: string = "chapter.txt";

async function openReviewAndHoldFileRead(
  page: Page,
  openReview: () => Promise<void>,
  fileName: string = chapterName,
): Promise<Route> {
  let delayed: Route | undefined;

  await page.route(
    "**/api/devices/*/rpc*",
    async (route: Route, request: Request): Promise<void> => {
      const { method, params }: { method: string; params: { path?: string } } =
        request.postDataJSON();

      if (!delayed && method === "git.diff" && params.path === fileName) {
        delayed = route;

        return;
      }

      await route.continue();
    },
  );

  await openReview();
  await expect.poll((): boolean => !!delayed).toBe(true);
  assert.isDefined(delayed);

  return delayed;
}

async function openReviewWithDelayedChapter({
  source,
  chapterLines,
}: {
  source: "history" | "worktree";
  chapterLines: number;
}): Promise<{
  page: Page;
  summaryPath: string;
  review: Locator;
  ending: Locator;
  loadChapter(): Promise<void>;
}> {
  const { page, directory }: Workbench = await startWorkbench();
  const git: GitCommand = await gitRepoFixture(directory);
  const summaryPath: string = join(directory, "abstract.txt");

  await page.setViewportSize({ width: 1440, height: 900 });
  await git("commit", "--allow-empty", "-m", "Start the manuscript");
  await writeFile(summaryPath, "Summary\n");
  await writeFile(join(directory, chapterName), "Paragraph\n".repeat(chapterLines));
  await writeFile(join(directory, "ending.txt"), "Conclusion\nCheck this line\n");

  if (source === "history") {
    await git("add", ".");
    await git("commit", "-m", "Complete the manuscript");
  }

  const delayedChapter: Route = await openReviewAndHoldFileRead(page, async (): Promise<void> => {
    await page.goto("git");
    if (source === "history") {
      await page.getByRole("button", { name: /^Complete the manuscript/ }).click();
    } else {
      await page.getByText(basename(summaryPath), { exact: true }).click();
    }
  });

  const review: Locator = page.getByRole("region", { name: en.git.diffRegion });
  const ending: Locator = review.getByText("Conclusion", { exact: true });

  async function loadChapter(): Promise<void> {
    await delayedChapter.continue();
    await review.getByText("Paragraph", { exact: true }).last().waitFor();
  }

  return { page, summaryPath, review, ending, loadChapter };
}

async function jumpToChapterAndReadLastParagraph(position: "middle" | "last"): Promise<{
  page: Page;
  directory: string;
  review: Locator;
  lastParagraph: Locator;
}> {
  const { page, directory }: Workbench = await startWorkbench();
  const git: GitCommand = await gitRepoFixture(directory);
  const chapter: string = join(directory, chapterName);
  const abstract: string = join(directory, "abstract.txt");
  const paragraphCount: number = 60;

  const chapterText = (state: string): string =>
    Array.from(
      { length: paragraphCount },
      (_, index) => `Paragraph ${index + 1} is ${state}.\n`,
    ).join("");

  await writeFile(abstract, "Draft summary\n");
  await writeFile(chapter, chapterText("draft"));
  await git("add", ".");
  await git("commit", "-m", "Start the manuscript");
  await writeFile(abstract, "New summary\n");
  await writeFile(chapter, chapterText("complete"));

  if (position === "middle") {
    await writeFile(join(directory, "ending.txt"), "The end\n");
  }

  await page.goto("git");
  await page.getByText("abstract.txt", { exact: true }).click();
  const review: Locator = page.getByRole("region", { name: en.git.diffRegion });

  const chapterNumber: string = position === "middle" ? "2/3" : "2/2";

  await review.getByRole("button", { name: en.git.nextFile }).click();
  await review.getByRole("button", { name: chapterNumber }).waitFor();

  const lastParagraph: Locator = review
    .locator(".diff-code")
    .filter({ hasText: `Paragraph ${paragraphCount} is complete.` });

  await lastParagraph.click();
  expect(await isInView(lastParagraph)).toBe(true);

  return { page, directory, review, lastParagraph };
}

test("switching a long chapter to split view keeps its last paragraph readable", async (): Promise<void> => {
  const { review, lastParagraph } = await jumpToChapterAndReadLastParagraph("middle");

  await lastParagraph.locator(".inline-edit").first().waitFor();
  await review.getByRole("button", { name: /switch to Split/ }).click();
  await review.locator(".diff-split .diff-code").filter({ hasText: "The end" }).waitFor();
  expect(await lastParagraph.isVisible()).toBe(true);
  expect(await isInView(lastParagraph)).toBe(true);
});

test("returning to a history tab after changing layout keeps its last line readable", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench();
  const git: GitCommand = await gitRepoFixture(directory);
  const chapterGroups: number = 90;

  const manuscriptFiles: Array<{ name: string; groups: number }> = [
    { name: "abstract.txt", groups: 1 },
    { name: chapterName, groups: chapterGroups },
    { name: "ending.txt", groups: 240 },
  ];

  await page.setViewportSize({ width: 1440, height: 900 });
  for (const version of ["draft", "approved"]) {
    for (const file of manuscriptFiles) {
      // Context between changes makes the default split rows shorter than unified rows.
      const lines: string[] = Array.from(
        { length: file.groups },
        (_, index) =>
          `${file.name} row ${index + 1} is ${version}.\nUnchanged ${file.name} row ${index + 1}.\n`,
      );

      await writeFile(join(directory, file.name), lines.join(""));
    }

    await git("add", ".");
    await git("commit", "-m", `Manuscript ${version}`);
  }

  await writeFile(join(directory, "abstract.txt"), "Second summary\n");
  await git("add", ".");
  await git("commit", "-m", "Another manuscript");
  await page.goto("git");
  await page.getByRole("button", { name: /^Manuscript approved/ }).click();
  const review: Locator = page.getByRole("region", { name: en.git.diffRegion });

  await review.getByRole("button", { name: en.git.nextFile }).click();
  await review.getByRole("button", { name: "2/3" }).waitFor();

  const lastLine: Locator = review
    .locator(".diff-code")
    .filter({ hasText: `Unchanged ${chapterName} row ${chapterGroups}.` })
    .last();

  await lastLine.click();
  expect(await isInView(lastLine)).toBe(true);
  const tabs: Locator = page.getByRole("group", { name: en.shell.openWorkPages });

  const originalTabName: string | null = await tabs
    .locator('button[aria-current="true"]')
    .getAttribute("aria-label");

  assert.isNotNull(originalTabName);
  await page.getByRole("button", { name: /^Another manuscript/ }).click({ button: "right" });
  await page.getByRole("menuitem", { name: en.git.openHistoryTab }).click();
  await review.getByText("Second summary", { exact: true }).waitFor();
  await review.getByRole("button", { name: /switch to Split/ }).click();
  await review.getByRole("button", { name: /switch to Unified/ }).waitFor();
  await tabs.getByRole("button", { name: originalTabName, exact: true }).click();
  await review.locator(".diff-split").first().waitFor();
  expect(await lastLine.isVisible(), "the cached last line remains available").toBe(true);
  // Pairing can replace the cell between resolving the locator and reading its bounds.
  await expect.poll((): Promise<boolean> => isInView(lastLine)).toBe(true);
  expect(await review.getByRole("button", { name: "2/3" }).isVisible()).toBe(true);
});

test("a shorter change list keeps the file reached with Next file even if it becomes binary", async (): Promise<void> => {
  const { page, directory, review } = await jumpToChapterAndReadLastParagraph("middle");

  await writeFile(join(directory, "abstract.txt"), "Draft summary\n");
  await writeFile(join(directory, chapterName), "\0");
  await review.getByRole("button", { name: en.git.updateReview }).click();

  const binaryNotice: Locator = review.getByText(`${chapterName} · binary`, { exact: true });

  await binaryNotice.waitFor();
  expect(await isInView(binaryNotice)).toBe(true);
  await review.getByRole("button", { name: "1/2" }).waitFor();
  await page.locator('button[aria-current="true"]').filter({ hasText: chapterName }).waitFor();
});

test("updating a split review keeps the end of a shorter chapter after its predecessor disappears", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench();
  const git: GitCommand = await gitRepoFixture(directory);
  const shortChapter: number = 8;
  const longChapter: number = 55;
  const files: string[] = ["abstract.txt", chapterName, "ending.txt", "notes.txt"];

  async function writeChapter(name: string, version: string, paragraphs: number): Promise<void> {
    const lines: string[] = Array.from(
      { length: paragraphs },
      (_, index) => `${name} paragraph ${index + 1} is ${version}.\n`,
    );

    await writeFile(join(directory, name), lines.join(""));
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  for (const name of files) {
    await writeChapter(name, "draft", shortChapter);
  }

  await git("add", ".");
  await git("commit", "-m", "Start the manuscript");
  for (const name of files) {
    await writeChapter(name, "approved", name === chapterName ? longChapter : shortChapter);
  }

  await page.goto("git");
  await page.getByText("abstract.txt", { exact: true }).click();

  const review: Locator = page.getByRole("region", { name: en.git.diffRegion });
  const code: Locator = review.locator(".diff-code");

  await review.getByRole("button", { name: /switch to Split/ }).click();
  await code.filter({ hasText: `${chapterName} paragraph ${longChapter} is approved.` }).click();

  // Once revised, the chapter will be as tall as its visible successor.
  const ending: Locator = code.filter({ hasText: "ending.txt paragraph 1 is approved." });

  await ending.locator(".inline-edit").first().waitFor();
  expect(await isInView(ending)).toBe(true);
  await writeChapter("abstract.txt", "draft", shortChapter);
  await writeChapter(chapterName, "revised", shortChapter);
  await review.getByRole("button", { name: en.git.updateReview }).click();

  const revised: Locator = code.filter({
    hasText: `${chapterName} paragraph ${shortChapter} is revised.`,
  });

  await review.getByRole("button", { name: "1/3" }).waitFor();
  expect(await isInView(revised)).toBe(true);
});

async function closeReviewFromWorktreeFile(page: Page, review: Locator): Promise<void> {
  await review.locator("header").getByRole("button", { name: en.git.openWorktree }).first().click();
  await review.waitFor({ state: "hidden" });
  const tabs: Locator = page.getByRole("group", { name: en.shell.openWorkPages });

  await tabs.getByRole("button", { name: /^Close.*Worktree/ }).click();
}

test("reopening a shorter chapter leaves the ending readable while loading", async (): Promise<void> => {
  const { page, directory, review } = await jumpToChapterAndReadLastParagraph("middle");

  await closeReviewFromWorktreeFile(page, review);
  await writeFile(join(directory, chapterName), "Abridged chapter\n");

  const delayed: Route = await openReviewAndHoldFileRead(page, async (): Promise<void> => {
    await page.goBack();
  });

  const ending: Locator = review.getByText("The end", { exact: true });

  await ending.waitFor();
  expect(await isInView(ending)).toBe(true);
  await delayed.continue();

  const revised: Locator = review.getByText("Abridged chapter", { exact: true });

  await revised.waitFor();
  expect(await isInView(revised)).toBe(true);
});

test("reopening the last file restores a paragraph deep in the chapter", async (): Promise<void> => {
  const { page, review, lastParagraph } = await jumpToChapterAndReadLastParagraph("last");

  await closeReviewFromWorktreeFile(page, review);
  await page.goBack();
  await lastParagraph.waitFor();
  expect(await isInView(lastParagraph)).toBe(true);
});

test.each(["click", "keyboard"] as const)(
  "choosing a line by %s keeps it in place when an earlier file arrives",
  async (input): Promise<void> => {
    const { page, review, ending, loadChapter } = await openReviewWithDelayedChapter({
      source: "worktree",
      chapterLines: 20,
    });

    await ending.waitFor();
    if (input === "click") {
      await ending.click();
    } else {
      const header: Locator = review.locator("header").filter({ hasText: chapterName });

      await header.getByRole("button", { name: en.git.openWorktree }).focus();
      // Tab through the next file's header into its diff.
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      await page.keyboard.press("ArrowDown");
    }

    const endingFile: Locator = review
      .locator("[data-review-file]")
      .filter({ has: page.getByText("Conclusion", { exact: true }) });

    await endingFile.getByRole("button", { name: en.git.comment, exact: true }).waitFor();
    const top: number = await ending.evaluate((line) => line.getBoundingClientRect().top);
    const viewport: Locator = review.locator(".scroll-area").first();
    const loadingHeight: number = await viewport.evaluate((view) => view.scrollHeight);

    await loadChapter();
    expect(await viewport.evaluate((view) => view.scrollHeight)).toBeGreaterThan(loadingHeight);
    expect(await ending.evaluate((line) => line.getBoundingClientRect().top)).toBe(top);
  },
);

test.each(["worktree", "history"] as const)(
  "dragging from the footer in %s keeps the selection when an earlier file arrives",
  async (source): Promise<void> => {
    const { page, review, ending, loadChapter } = await openReviewWithDelayedChapter({
      source,
      chapterLines: 40,
    });

    const selectedLine: Locator = review.getByText("Check this line", { exact: true });

    const selected = (): Promise<boolean> =>
      selectedLine.evaluate((line) => window.getSelection()?.containsNode(line) ?? false);

    if (source === "history") {
      // A committed chapter has a full-size placeholder. Scroll past it before it arrives.
      const viewport: Locator = review.locator(".scroll-area").first();

      await review.getByText("Summary", { exact: true }).hover();
      await page.mouse.wheel(0, await viewport.evaluate((element) => element.clientHeight));
    }

    await ending.waitFor();
    await expect.poll(() => isInView(selectedLine)).toBe(true);
    await review.getByRole("status").last().hover();
    await page.mouse.down();
    await ending.hover();
    await page.mouse.up();

    const top: number = await ending.evaluate((line) => line.getBoundingClientRect().top);

    expect(await selected()).toBe(true);
    await loadChapter();
    expect(await ending.evaluate((line) => line.getBoundingClientRect().top)).toBe(top);
    expect(await selected()).toBe(true);
  },
);

test("dragging back to the summary keeps the ending in place when the chapter arrives", async (): Promise<void> => {
  const { page, review, ending, loadChapter } = await openReviewWithDelayedChapter({
    source: "worktree",
    chapterLines: 20,
  });

  const selectedText = (): Promise<string | undefined> =>
    page.evaluate(() => window.getSelection()?.toString());

  await ending.hover();
  await page.mouse.down();
  await review.getByText("Summary", { exact: true }).hover();
  await page.mouse.up();
  expect(await selectedText()).toContain("Conclusion");
  expect(await review.getByText(en.common.reading, { exact: true }).isVisible()).toBe(true);
  const start: Point = await readCenter(ending);

  await loadChapter();
  expect(await selectedText()).toContain("Paragraph");
  expect(await selectedText()).toContain("Conclusion");
  expect((await readCenter(ending)).y).toBe(start.y);
});

async function commitDraftAndReviseChapter(
  directory: string,
  paragraphs: number = 4,
): Promise<GitCommand> {
  const git: GitCommand = await gitRepoFixture(directory);
  const chapterPath: string = join(directory, chapterName);

  await writeFile(chapterPath, "Draft paragraph\n".repeat(paragraphs));
  await git("add", chapterName);
  await git("commit", "-m", "Start the chapter");
  await writeFile(chapterPath, "Final paragraph\n".repeat(paragraphs));

  return git;
}

test("dragging the review scrollbar preserves the selected column and text", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench({
    ignoreDefaultArgs: ["--hide-scrollbars"],
  });

  const longChapter: number = 60;

  await commitDraftAndReviseChapter(directory, longChapter);
  await page.goto("git");
  await page.getByText(chapterName, { exact: true }).click();
  const review: Locator = page.getByRole("region", { name: en.git.diffRegion });
  const viewport: Locator = review.locator(".scroll-area").first();
  const draft: Locator = review.locator(".diff-split .diff-code-delete");
  const paragraphsToDrag: number = 2;

  await review.getByRole("button", { name: /switch to Split/ }).click();
  await draft.first().locator(".inline-edit").first().waitFor();
  await draft.first().hover();
  await page.mouse.down();
  await draft.nth(paragraphsToDrag).hover();
  await page.mouse.up();

  const selected = (): Promise<string | undefined> =>
    page.evaluate((): string | undefined => window.getSelection()?.toString());

  const text: string | undefined = await selected();

  expect(text).toContain("Draft paragraph");

  const thumb: Point = await viewport.evaluate((view: Element): Point => {
    const box: DOMRect = view.getBoundingClientRect();
    const width: number = box.width - view.clientWidth;
    const scale: number = view.clientHeight / view.scrollHeight;

    return {
      x: box.right - width / 2,
      y: box.top + (view.scrollTop + view.clientHeight / 2) * scale,
    };
  });

  const scrollTop = (): Promise<number> =>
    viewport.evaluate((view: Element): number => view.scrollTop);

  const initialScroll: number = await scrollTop();
  const center: Point = await readCenter(viewport);

  await page.mouse.move(thumb.x, thumb.y);
  await page.mouse.down();
  expect(await selected()).toBe(text);
  await page.mouse.move(thumb.x, center.y);
  await expect.poll(scrollTop).toBeGreaterThan(initialScroll);
  expect(await selected()).toBe(text);
  await page.mouse.up();
  expect(await selected()).toBe(text);

  const message: Locator = page.getByRole("textbox", { name: /Message for / });

  await page.keyboard.press("ControlOrMeta+c");
  await message.press("ControlOrMeta+v");
  const pasted: string = await message.inputValue();

  expect(pasted).toContain("Draft paragraph");
  expect(pasted).not.toContain("Final paragraph");
});

test("switching sides across split files copies the chosen version until Select All", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench();
  const git: GitCommand = await gitRepoFixture(directory);
  const ending: string = "ending.txt";
  const credits: string = "credits.txt";
  const dedication: string = join(directory, "dedication.txt");

  await writeFile(join(directory, chapterName), "Draft chapter\n");
  await writeFile(dedication, "Draft dedication\n");
  await writeFile(join(directory, ending), "Draft ending\n");
  await git("add", ".");
  await git("commit", "-m", "Start the manuscript");
  await writeFile(join(directory, chapterName), "Revised chapter");
  await rm(dedication);
  await writeFile(join(directory, credits), "Revised credits\n");
  // Keep the addition in path order between the chapter and the ending.
  await git("add", "--intent-to-add", credits);
  await writeFile(join(directory, ending), "Revised ending\n");
  await writeFile(join(directory, "notes.txt"), "New notes\n");
  await page.goto("git");
  await page.getByText(chapterName, { exact: true }).click();

  const review: Locator = page.getByRole("region", { name: en.git.diffRegion });
  const message: Locator = page.getByRole("textbox", { name: /Message for / });

  await review.getByRole("button", { name: /switch to Split/ }).click();

  // Begin in the ending's right column. The next drag reaches that file from the left column.
  await review.getByText("Revised ending", { exact: true }).hover();
  await page.mouse.down();
  await review.getByText("Revised chapter", { exact: true }).hover();
  await page.mouse.up();
  await review.getByText("Draft chapter", { exact: true }).hover();
  await page.mouse.down();
  await review.getByText("Draft ending", { exact: true }).hover();
  await page.mouse.up();
  await page.keyboard.press("ControlOrMeta+c");
  await message.press("ControlOrMeta+v");
  const pasted: string = await message.inputValue();

  expect(pasted).toContain("Draft dedication");
  expect(pasted).toContain("Draft ending");
  expect.soft(pasted).not.toContain("Revised");
  expect(pasted).not.toContain(ending);
  expect(pasted).not.toContain(en.git.noNewlineNew);
  expect(pasted).not.toContain("\n\n");

  // A newly added file fills the row. Dragging back from it selects the revised column.
  await review.getByText("New notes", { exact: true }).hover();
  await page.mouse.down();
  await review.getByText("Revised chapter", { exact: true }).hover();
  await page.mouse.up();
  await page.keyboard.press("ControlOrMeta+c");
  await message.press("ControlOrMeta+a");
  await message.press("ControlOrMeta+v");
  const fromNotes: string = await message.inputValue();

  expect(fromNotes).toContain("Revised credits");
  expect(fromNotes).toContain("Revised ending");
  expect.soft(fromNotes).not.toContain("Draft");
  await review.getByText("Draft chapter", { exact: true }).click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("ControlOrMeta+c");
  await message.press("ControlOrMeta+a");
  await message.press("ControlOrMeta+v");
  expect(await message.inputValue()).toContain("Revised ending");
});

test.each(["Summary", en.common.reading])(
  "wheeling back to %s keeps that file in place and preserves the selection in the ending",
  async (target): Promise<void> => {
    const { page, review, ending, loadChapter } = await openReviewWithDelayedChapter({
      source: "worktree",
      chapterLines: 20,
    });

    const viewport: Locator = review.locator(".scroll-area").first();
    const scrollTop = (): Promise<number> => viewport.evaluate((element) => element.scrollTop);

    const selectedText = (): Promise<string | undefined> =>
      page.evaluate(() => window.getSelection()?.toString());

    await ending.click({ clickCount: 3 });
    const selection: string | undefined = await selectedText();

    expect(selection).toContain("Conclusion");
    await review.getByText(target, { exact: true }).hover();
    const distanceToTop: number = await scrollTop();

    expect(distanceToTop).toBeGreaterThan(0);
    await page.mouse.wheel(0, -distanceToTop);
    await expect.poll(scrollTop).toBe(0);
    await loadChapter();
    expect(await scrollTop()).toBe(0);
    expect(await selectedText()).toBe(selection);
  },
);

test("wheeling over the ending keeps its position when a shorter chapter arrives above it", async (): Promise<void> => {
  const { page, review, ending, loadChapter } = await openReviewWithDelayedChapter({
    source: "history",
    chapterLines: 1,
  });

  await review.getByText("Summary", { exact: true }).click();
  await review.getByRole("button", { name: en.git.comment, exact: true }).click();

  const comment: Locator = review.getByRole("textbox", { name: en.git.comment });
  const viewport: Locator = review.locator(".scroll-area").first();

  await comment.waitFor();
  await page.keyboard.type("Check the summary");
  expect(await isInView(comment)).toBe(true);
  await ending.hover();

  const viewportTop: number = await viewport.evaluate(
    (view): number => view.getBoundingClientRect().top,
  );

  const commentBox: Awaited<ReturnType<Locator["boundingBox"]>> = await comment.boundingBox();

  assert.isNotNull(commentBox);

  const distance: number = Math.round(commentBox.y - viewportTop);
  const scrollTop = (): Promise<number> => viewport.evaluate((view): number => view.scrollTop);

  await page.mouse.wheel(0, distance);
  await expect.poll(scrollTop).toBe(distance);
  expect(await isInView(comment)).toBe(true);
  expect(await comment.evaluate((field): boolean => field === document.activeElement)).toBe(true);

  const reviewHeight = (): Promise<number> =>
    viewport.evaluate((view): number => view.scrollHeight);

  const endingTop = (): Promise<number> =>
    ending.evaluate((line): number => line.getBoundingClientRect().top);

  const loadingHeight: number = await reviewHeight();
  const readingPosition: number = await endingTop();

  await loadChapter();

  const shrinkage: number = loadingHeight - (await reviewHeight());

  expect(shrinkage).toBeGreaterThan(0);
  expect(shrinkage).toBeLessThan(distance);
  expect(await endingTop()).toBe(readingPosition);
  expect(await comment.inputValue()).toBe("Check the summary");
});

test("scrolling past another file keeps the inline comment ready for typing", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench();
  const git: GitCommand = await gitRepoFixture(directory);

  const paragraphs: string[] = Array.from(
    { length: 100 },
    (_, index) => `Paragraph ${index + 1}\n`,
  );

  await git("commit", "--allow-empty", "-m", "Start the manuscript");
  await writeFile(join(directory, "chapter.txt"), paragraphs.join(""));
  await writeFile(join(directory, "ending.txt"), "The end\n");
  await page.goto("git");
  await page.getByText("chapter.txt", { exact: true }).click();

  const review: Locator = page.getByRole("region", { name: en.git.diffRegion });
  const first: Locator = review.getByText("Paragraph 1", { exact: true });
  const last: Locator = review.getByText("The end", { exact: true });

  await first.waitFor();
  await review.getByRole("button", { name: en.git.nextFile }).click();
  await last.click();
  await review.getByRole("button", { name: en.git.comment, exact: true }).click();
  const comment: Locator = review.getByRole("textbox", { name: en.git.comment });

  await comment.waitFor();
  await page.keyboard.type("Check ");
  await last.hover();
  const viewport: Locator = review.locator(".scroll-area").first();
  const distance: number = await viewport.evaluate((element) => element.scrollTop);

  expect(distance).toBeGreaterThan(await viewport.evaluate((element) => element.clientHeight));
  await page.mouse.wheel(0, -distance);
  await first.waitFor();
  await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).toBe(0);
  await page.mouse.wheel(0, distance);
  await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).toBe(distance);
  await page.keyboard.type("ending");
  expect(await comment.inputValue()).toBe("Check ending");
});

async function delayReviewWorkers(page: Page): Promise<() => Promise<void>> {
  // Keep the ordinary rows on screen until the reader has started interacting.
  const releaseWorkers: JSHandle<() => void> = await page.evaluateHandle(() => {
    const post: Worker["postMessage"] = Worker.prototype.postMessage;
    const pending: Array<() => void> = [];

    Worker.prototype.postMessage = function (
      this: Worker,
      message: unknown,
      options?: Transferable[] | StructuredSerializeOptions,
    ): void {
      const settings: StructuredSerializeOptions | undefined = Array.isArray(options)
        ? { transfer: options }
        : options;

      pending.push((): void => post.call(this, message, settings));
    };

    return (): void => {
      Worker.prototype.postMessage = post;
      for (const send of pending) {
        send();
      }
    };
  });

  return (): Promise<void> => releaseWorkers.evaluate((release) => release());
}

test("switching to split while writing keeps the unfinished comment editable", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench();

  await commitDraftAndReviseChapter(directory);
  await page.goto("git");
  const releaseWorkers: () => Promise<void> = await delayReviewWorkers(page);

  await page.getByText(chapterName, { exact: true }).click();
  const review: Locator = page.getByRole("region", { name: en.git.diffRegion });

  await review.getByText("Final paragraph", { exact: true }).first().click();
  await review.getByRole("button", { name: en.git.comment, exact: true }).click();
  const comment: Locator = review.getByRole("textbox", { name: en.git.comment });

  await comment.fill("Check ");
  await review.getByRole("button", { name: /switch to Split/ }).click();
  await review.getByRole("button", { name: /switch to Unified/ }).waitFor();
  expect(await comment.isVisible()).toBe(true);
  await comment.press("End");
  await page.keyboard.type("the wording");
  await releaseWorkers();
  expect(await comment.inputValue()).toBe("Check the wording");
});

test("waiting for a split chapter does not displace the ending below it", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench();

  await commitDraftAndReviseChapter(directory);
  await writeFile(join(directory, "ending.txt"), "The end\n");
  await page.goto("git");

  const releaseWorkers: () => Promise<void> = await delayReviewWorkers(page);

  await page.getByText(chapterName, { exact: true }).click();

  const review: Locator = page.getByRole("region", { name: en.git.diffRegion });
  const ending: Locator = review.getByText("The end", { exact: true });

  const endingTop = (): Promise<number> =>
    ending.evaluate((line): number => line.getBoundingClientRect().top);

  await review.getByText("Final paragraph", { exact: true }).first().waitFor();
  await ending.click();
  const originalTop: number = await endingTop();

  await review.getByRole("button", { name: /switch to Split/ }).click();
  await review.locator(".diff-split .diff-code").filter({ hasText: "The end" }).waitFor();
  expect(await endingTop()).toBe(originalTop);
  await releaseWorkers();
  await review.locator(".diff-split .inline-edit").first().waitFor();
});

test("wheeling back over the ending keeps its line in place as the chapter reloads", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench();
  const git: GitCommand = await commitDraftAndReviseChapter(directory);

  await writeFile(join(directory, "ending.txt"), "The end\n");
  await git("add", ".");
  await git("commit", "-m", "Finish the chapter");
  await page.goto("git");
  await page.getByRole("button", { name: /^Finish the chapter/ }).click();

  const review: Locator = page.getByRole("region", { name: en.git.diffRegion });
  const ending: Locator = review.getByText("The end", { exact: true });
  const chapter: Locator = review.getByText("Final paragraph", { exact: true }).first();
  const paired: Locator = review.locator(".diff-split .inline-edit").first();
  const viewport: Locator = review.locator(".scroll-area").first();

  await review.getByRole("button", { name: /switch to Split/ }).click();
  await paired.waitFor();
  const original: Point = await readCenter(ending);

  await review.getByRole("button", { name: en.git.nextFile }).click();
  await chapter.waitFor({ state: "detached" });
  await ending.click();
  const distance: number = await viewport.evaluate((view): number => view.scrollTop);
  const releaseWorkers: () => Promise<void> = await delayReviewWorkers(page);

  // A passive wheel can reach the chapter's empty space after the browser has scrolled.
  await page.mouse.wheel(0, -distance);
  await chapter.waitFor();
  expect((await readCenter(ending)).y).toBe(original.y);
  await releaseWorkers();
  await paired.waitFor();
  expect((await readCenter(ending)).y).toBe(original.y);
});

test.each(["comment", "selection"] as const)(
  "split rows align independently of a %s in another file",
  async (interaction): Promise<void> => {
    const { page, directory }: Workbench = await startWorkbench();
    const git: GitCommand = await gitRepoFixture(directory);
    const chapters: string[] = ["Introduction", "Outline"];

    for (const version of ["draft", "approved"]) {
      for (const chapter of chapters) {
        const text: string = [1, 2, 3]
          .map((line: number): string => `${chapter} paragraph ${line} is ${version}.\n`)
          .join("");

        await writeFile(join(directory, `${chapter}.txt`), text);
      }

      await git("add", ".");
      await git("commit", "-m", `Manuscript ${version}`);
    }

    await page.goto("git");

    const releaseWorkers = await delayReviewWorkers(page);

    await page.getByRole("button", { name: /^Manuscript approved/ }).click();
    const review: Locator = page.getByRole("region", { name: en.git.diffRegion });

    await review.getByRole("button", { name: /switch to Split/ }).click();

    // Adjacent changes can already share a row before the worker matches the paragraphs.
    await review
      .locator(".diff-split .diff-line")
      .filter({ hasText: "Outline paragraph 3 is draft." })
      .filter({ hasText: "Outline paragraph 1 is approved." })
      .waitFor();

    const introduction: Locator = review
      .locator(".diff-code")
      .filter({ hasText: "Introduction paragraph 1 is approved." });

    const pairedRow = (chapter: string): Locator =>
      review
        .locator(".diff-line")
        .filter({ hasText: `${chapter} paragraph 1 is draft.` })
        .filter({ hasText: `${chapter} paragraph 1 is approved.` });

    const comment: Locator = review.getByRole("textbox", { name: en.git.comment });

    const selectedText = (): Promise<string | undefined> =>
      page.evaluate(() => window.getSelection()?.toString());

    if (interaction === "comment") {
      await introduction.click();
      await review.getByRole("button", { name: en.git.comment, exact: true }).click();
      await comment.pressSequentially("Verify");
    } else {
      await introduction.selectText();
      await expect.poll(selectedText).toContain("Introduction paragraph 1 is approved.");
    }

    const selection: string | undefined = await selectedText();

    await releaseWorkers();

    await pairedRow("Outline").waitFor();
    expect(await pairedRow("Introduction").count()).toBe(0);

    if (interaction === "comment") {
      await introduction.locator(".inline-edit").first().waitFor();
      await page.keyboard.type(" title");
      expect(await comment.inputValue()).toBe("Verify title");

      // Select the paragraph after matching finishes and submit the comment by keyboard.
      await introduction.selectText();
      await comment.press("Control+Enter");
      await comment.waitFor({ state: "detached" });
      expect(await selectedText()).toContain("Introduction paragraph 1 is approved.");
    } else {
      expect(await selectedText()).toBe(selection);
    }

    await introduction.click();
    await pairedRow("Introduction").waitFor();
  },
);

test("following a split diff never clears the old rows before the new rows are ready", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench();
  const git: GitCommand = await gitRepoFixture(directory);
  const path: string = join(directory, "chapter.txt");

  await writeFile(path, "This chapter is incomplete.\n");
  await git("add", ".");
  await git("commit", "-m", "Start the chapter");
  await writeFile(path, "This chapter is ready.\n");
  await page.goto("git");
  await page.getByText("chapter.txt", { exact: true }).click();
  const review: Locator = page.getByRole("region", { name: en.git.diffRegion });

  await review.getByRole("button", { name: /switch to Split/ }).click();
  await review.locator(".diff-split .inline-edit").first().waitFor();
  await page.getByRole("textbox", { name: /Message for / }).click();

  const checkRows = await review.evaluateHandle((region): (() => boolean) => {
    let cleared: boolean = false;

    const observer = new MutationObserver(() => {
      if (!region.querySelector(".diff-split .diff-line")) {
        cleared = true;
      }
    });

    observer.observe(region, { childList: true, subtree: true });

    return (): boolean => {
      observer.disconnect();

      return cleared;
    };
  });

  await writeFile(path, "This chapter is approved.\n");
  await review.locator(".diff-split .diff-code").filter({ hasText: "approved" }).waitFor();
  expect(await checkRows.evaluate((wasCleared) => wasCleared())).toBe(false);
});

test("clearing the review draft hides its title bar button but keeps the editor open", async ({
  signal,
}: TestContext): Promise<void> => {
  const workbench: Workbench = await startWorkbench();
  const page: Page = workbench.page;

  await openTerminal(workbench, signal);

  const titleButton: Locator = page.getByRole("button", {
    name: en.git.reviewDraft,
    exact: true,
    includeHidden: true,
  });

  const editor: Locator = page.getByRole("textbox", { name: en.git.reviewDraft });

  expect(await titleButton.isVisible()).toBe(false);
  await page.keyboard.press("Control+Shift+Enter");
  await page.getByRole("button", { name: en.git.reviewInCompose }).click();
  await editor.fill("Check chapter headings.");
  await editor.press("Escape");
  await page.getByRole("button", { name: en.terminal.composeClose }).click();

  await titleButton.click();
  expect(await editor.inputValue()).toBe("Check chapter headings.");
  expect(await titleButton.isVisible()).toBe(true);
  await editor.fill("");
  expect(await titleButton.isVisible()).toBe(false);

  const revision: string = "Check the table of contents.";

  await editor.fill(revision);
  await editor.press("Escape");
  await titleButton.click();
  expect(await editor.inputValue()).toBe(revision);

  await editor.fill("");
  await editor.press("Escape");
  await editor.waitFor({ state: "hidden" });
  await page.keyboard.press("Tab");

  const toggleTools: Locator = page.getByRole("button", { name: en.shell.collapseTools });

  expect(await toggleTools.and(page.locator(":focus")).isVisible()).toBe(true);
});

test("switching file tabs keeps the current file distinct from a multi-selection", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench();

  await writeFile(join(directory, "intro.txt"), "Introduction");
  await writeFile(join(directory, "ending.txt"), "Conclusion");
  await writeFile(join(directory, "notes.txt"), "Sources");
  await page.goto("files");

  const intro: Locator = page.getByRole("button", { name: "intro.txt", exact: true });
  const ending: Locator = page.getByRole("button", { name: "ending.txt", exact: true });
  const notes: Locator = page.getByRole("button", { name: "notes.txt", exact: true });

  await intro.click();
  await ending.click();
  await page.getByRole("button", { name: "intro.txt · Files", exact: true }).click();
  await notes.click({ modifiers: ["Control"] });

  expect(await intro.getAttribute("aria-current")).toBe("true");
  expect(await intro.getAttribute("aria-pressed")).toBe("false");

  for (const selected of [ending, notes]) {
    expect(await selected.getAttribute("aria-current")).toBeNull();
    expect(await selected.getAttribute("aria-pressed")).toBe("true");
  }
});

async function stageNotesDirectory(directory: string): Promise<string> {
  const git: GitCommand = await gitRepoFixture(directory);
  const notes: string = join(directory, "notes");
  const target: string = "notes/summary.txt";

  // Restoring the original file would overwrite the new directory.
  await writeFile(notes, "Outline\n");
  await git("add", "notes");
  await git("commit", "-m", "Start the outline");
  await rm(notes);
  await mkdir(notes);
  await writeFile(join(directory, target), "Summary\n");
  await git("add", "-A");

  const chapterCount: number = 50;

  for (let chapter = 1; chapter <= chapterCount; chapter++) {
    await writeFile(join(notes, `chapter-${chapter}.txt`), `Chapter ${chapter}\n`);
  }

  return target;
}

test("Git results and discard details reveal the same file without opening or selecting it", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench();
  const target: string = await stageNotesDirectory(directory);

  await page.goto("files");
  const files: Locator = page.getByRole("complementary", { name: en.files.list });
  const current: Locator = files.getByRole("button", { name: /^chapter-1\.txt/ });
  const summary: Locator = files.getByRole("button", { name: /^summary\.txt/ });
  const gitTab: Locator = page.getByRole("tab", { name: en.common.git });
  const deletion: Locator = page.getByRole("button", { name: /^notes · Staged changes/ });

  await files.getByRole("button", { name: /^notes\b/ }).click();
  await current.click();
  expect(await isInView(summary)).toBe(false);
  await gitTab.click();
  await deletion.hover();
  await page.getByRole("button", { name: "Unstage notes", exact: true }).click();
  await page.getByRole("button", { name: target, exact: true }).click();

  const rowShadow = (file: Locator): Promise<string> =>
    file.evaluate((button: HTMLElement): string => {
      const row: Element | null = button.closest(".list-row");

      if (!row) {
        throw new Error("The file button has no list row");
      }

      return getComputedStyle(row).boxShadow;
    });

  await expect.poll(() => isInView(summary)).toBe(true);
  expect(await rowShadow(summary)).not.toBe("none");
  expect(await rowShadow(summary)).not.toBe(await rowShadow(current));
  expect(await current.getAttribute("aria-current")).toBe("true");
  expect(await current.getAttribute("aria-pressed")).toBe("true");
  expect(await summary.getAttribute("aria-current")).toBeNull();
  expect(await summary.getAttribute("aria-pressed")).toBe("false");
  expect(await summary.and(page.locator(":focus")).isVisible()).toBe(false);

  await current.scrollIntoViewIfNeeded();
  expect(await isInView(summary)).toBe(false);
  await gitTab.click();
  await deletion.hover();

  await deletion
    .locator("..")
    .getByRole("button", { name: /^Discard all changes/ })
    .click();

  await page.getByRole("dialog").getByRole("button", { name: target, exact: true }).click();
  await expect.poll(() => isInView(summary)).toBe(true);
  expect(await current.getAttribute("aria-current")).toBe("true");
});

test("a completed Git reveal does not scroll to a new file at the missing path", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench();
  const target: string = await stageNotesDirectory(directory);
  const path: string = join(directory, target);

  await page.goto("git");
  await page.getByRole("button", { name: /^notes · Staged changes/ }).hover();
  await page.getByRole("button", { name: "Unstage notes", exact: true }).click();
  const link: Locator = page.getByRole("button", { name: target, exact: true });

  await link.waitFor();
  await rm(path);
  await link.click();

  const files: Locator = page.getByRole("complementary", { name: en.files.list });
  const first: Locator = files.getByRole("button", { name: /^chapter-1\.txt/ });
  const summary: Locator = files.getByRole("button", { name: /^summary\.txt/ });

  await first.waitFor();
  expect(await summary.count()).toBe(0);
  expect(await isInView(first)).toBe(true);

  await writeFile(path, "A different summary\n");
  await summary.waitFor();
  expect(await isInView(first)).toBe(true);
  expect(await isInView(summary)).toBe(false);
});

test("a phone clears file selections only when a Git reveal changes folders", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench();
  const target: string = await stageNotesDirectory(directory);
  const touch: CDPSession = await page.context().newCDPSession(page);

  await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await page.setViewportSize(phoneViewport);
  await page.goto("files");
  await page.getByRole("button", { name: en.shell.expandTools }).click();

  const multiSelect: Locator = page.getByRole("menuitem", { name: en.common.multiSelect });
  const clearSelection: Locator = page.getByRole("button", { name: en.common.clearSelection });
  const summary: Locator = page.getByRole("button", { name: /^summary\.txt/ });
  const summaryCheck: Locator = page.getByRole("checkbox", { name: "Select summary.txt" });

  async function revealSummary(): Promise<void> {
    await page.getByRole("tab", { name: en.common.git }).click();
    await page.getByRole("button", { name: "Unstage notes", exact: true }).click();
    await page.getByRole("button", { name: target, exact: true }).click();
    await expect.poll(() => isInView(summary)).toBe(true);
  }

  await page.getByRole("button", { name: "File actions for notes", exact: true }).click();
  await multiSelect.click();
  expect(await page.getByRole("checkbox", { name: "Select notes" }).isChecked()).toBe(true);
  await revealSummary();
  expect(await clearSelection.isVisible()).toBe(false);

  await page.getByRole("button", { name: "File actions for summary.txt" }).click();
  await multiSelect.click();
  await revealSummary();
  expect(await summaryCheck.isChecked()).toBe(true);
  await page.getByRole("button", { name: en.files.moveSelected }).click();

  const dialog: Locator = page.getByRole("dialog");

  const parent: Locator = dialog.getByRole("textbox", {
    name: "Destination for notes",
    exact: true,
  });

  await dialog.getByRole("textbox", { name: `Destination for ${target}` }).waitFor();
  expect(await parent.isVisible()).toBe(false);
});

async function openWorktreeReview(related?: {
  name: string;
  contents: string;
}): Promise<{ page: Page; diff: Locator; path: string }> {
  const { page, directory }: Workbench = await startWorkbench();
  const git: GitCommand = await gitRepoFixture(directory);
  const filename: string = "review.txt";
  const path: string = join(directory, filename);

  await git("commit", "--allow-empty", "-m", "Start the review");
  await writeFile(path, "First draft\n");
  if (related) {
    await writeFile(join(directory, related.name), related.contents);
  }

  await page.goto("git");
  await page.getByText(filename, { exact: true }).click();

  const diff: Locator = page.getByRole("region", { name: en.git.diffRegion });

  await diff.getByText("First draft", { exact: true }).waitFor();

  return { page, diff, path };
}

test("an edit before the first patch arrives still reaches the review", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench();
  const git: GitCommand = await gitRepoFixture(directory);
  const path: string = join(directory, chapterName);

  await git("commit", "--allow-empty", "-m", "Begin the book");
  await writeFile(path, "Early draft\n");

  const delayed: Route = await openReviewAndHoldFileRead(page, async (): Promise<void> => {
    await page.goto("git");
    await page.getByText(chapterName, { exact: true }).click();
  });

  const firstPatch: APIResponse = await delayed.fetch();

  const nextCheck: Promise<PlaywrightResponse> = page.waitForResponse((response): boolean => {
    const request: { method: string } | null = response.request().postDataJSON();

    return request?.method === "git.diffFiles";
  });

  await writeFile(path, "Revised chapter\n");
  await nextCheck;
  await delayed.fulfill({ response: firstPatch });
  const diff: Locator = page.getByRole("region", { name: en.git.diffRegion });

  await expect
    .poll((): Promise<string> => diff.locator(".diff-code").innerText())
    .toBe("Revised chapter");
});

test("leaving the diff during a change check shows the new text without another edit", async (): Promise<void> => {
  const { page, diff, path } = await openWorktreeReview();

  await diff.getByText("First draft", { exact: true }).click();

  const check: Route = await openReviewAndHoldFileRead(
    page,
    () => writeFile(path, "Revised while reading\n"),
    basename(path),
  );

  await page.locator("header strong").filter({ hasText: "project" }).click();
  await check.continue();

  await expect
    .poll((): Promise<string> => diff.locator(".diff-code").innerText())
    .toBe("Revised while reading");
});

test("resuming updates still shows the revision when a neighboring file arrives first", async (): Promise<void> => {
  const { page, summaryPath, review, loadChapter } = await openReviewWithDelayedChapter({
    source: "worktree",
    chapterLines: 1,
  });

  await review.getByText("Summary", { exact: true }).click();
  await writeFile(summaryPath, "Revised summary\n");
  await review.getByRole("button", { name: en.git.updateChanges }).waitFor();

  const summaryRead: Route = await openReviewAndHoldFileRead(
    page,
    () => page.locator("header strong").filter({ hasText: "project" }).click(),
    basename(summaryPath),
  );

  await loadChapter();
  await summaryRead.continue();
  await expect.poll((): Promise<string> => review.innerText()).toContain("Revised summary");
  expect(await review.getByText("Paragraph", { exact: true }).isVisible()).toBe(true);
});

test("worktree updates pause for selected text and resume on return", async (): Promise<void> => {
  const { page, diff, path } = await openWorktreeReview({
    name: "summary.txt",
    contents: "Related notes\n",
  });

  await diff.getByText("Related notes", { exact: true }).waitFor();

  await writeFile(path, "Ready to read\n");

  const sentence: Locator = diff.getByText("Ready to read", { exact: true });

  await sentence.selectText();
  await writeFile(path, "Another edit\n");
  await diff.getByRole("button", { name: en.git.updateChanges }).waitFor();
  expect(await sentence.isVisible()).toBe(true);

  expect(await page.evaluate((): string | undefined => window.getSelection()?.toString())).toBe(
    "Ready to read",
  );

  await diff.locator("header").getByRole("button", { name: en.git.openWorktree }).first().click();
  await diff.waitFor({ state: "hidden" });
  await writeFile(path, "Revised while away\n");

  const tabs: Locator = page.getByRole("group", { name: en.shell.openWorkPages });

  await tabs.getByText(en.git.worktree, { exact: true }).click();
  await diff.getByText("Revised while away", { exact: true }).waitFor();
  await writeFile(path, "Still following\n");
  await diff.getByText("Still following", { exact: true }).waitFor();
});

test.each(["contextmenu", "touchcancel", "blur", "dragend"] as const)(
  "%s pauses updates until the next wheel outside the diff",
  async (interruption): Promise<void> => {
    const { page, diff, path } = await openWorktreeReview();
    const sentence: Locator = diff.getByText("First draft", { exact: true });
    const input: CDPSession = await page.context().newCDPSession(page);

    if (interruption === "touchcancel") {
      const point: Point = await readCenter(sentence);

      await input.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
      await input.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
    } else if (interruption === "dragend") {
      const filename: Locator = diff.getByText(basename(path), { exact: true });

      await filename.selectText();
      await filename.hover();
      await page.mouse.down();
      // Safari sends dragend in place of pointerup or pointercancel.
      await filename.dispatchEvent("dragstart");
      await filename.dispatchEvent("dragend");
    } else {
      await sentence.hover();
      if (interruption === "contextmenu") {
        await page.mouse.down({ button: "right" });
      } else {
        await page.mouse.down();

        // Replay the window event when another application takes the release.
        await page.evaluate((): void => {
          window.dispatchEvent(new FocusEvent("blur"));
        });
      }
    }

    await writeFile(path, "Ready for review\n");
    await diff.getByRole("button", { name: en.git.updateChanges }).waitFor();

    // Wheel outside without sending a pointer move or release back to the page.
    const title: Point = await readCenter(
      page.locator("header strong").filter({ hasText: "project" }),
    );

    await input.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      ...title,
      deltaX: 0,
      deltaY: await sentence.evaluate((element): number => element.clientHeight),
    });

    await expect
      .poll((): Promise<string> => diff.locator(".diff-code").innerText())
      .toBe("Ready for review");
  },
);

async function wheelDownOneLine(line: Locator): Promise<void> {
  await line.hover();
  const height: number = await line.evaluate((element: Element): number => element.clientHeight);

  await line.page().mouse.wheel(0, height);
}

test("the first wheel event pauses a patch ready to replace the text", async (): Promise<void> => {
  const { page, diff, path } = await openWorktreeReview();
  const sentence: Locator = diff.getByText("First draft", { exact: true });

  // Deliver the parsed response during the wheel event, before the next render.
  const response: JSHandle<{ ready: Promise<void> }> = await page.evaluateHandle(() => {
    const ready: Promise<void> = new Promise<void>((notify) => {
      const send: typeof fetch = window.fetch;

      window.fetch = async (
        resource: RequestInfo | URL,
        options?: RequestInit,
      ): Promise<Response> => {
        const result: Response = await send(resource, options);

        if (typeof options?.body !== "string") {
          return result;
        }

        const request: { method: string } = JSON.parse(options.body);

        if (request.method !== "git.diff") {
          return result;
        }

        window.fetch = send;
        const reply: Reply<GitDiff> = await result.json();

        result.json = (): Promise<Reply<GitDiff>> =>
          new Promise<Reply<GitDiff>>((release) => {
            window.addEventListener("wheel", () => release(reply), { once: true, passive: true });
            notify();
          });

        return result;
      };
    });

    return { ready };
  });

  await writeFile(path, "Ready for publication\n");
  await response.evaluate(({ ready }): Promise<void> => ready);
  await wheelDownOneLine(sentence);
  const notice: Locator = diff.getByRole("button", { name: en.git.updateChanges });

  await notice.or(diff.getByText("Ready for publication", { exact: true })).waitFor();
  expect(await sentence.isVisible()).toBe(true);
  expect(await notice.isVisible()).toBe(true);
});

test("a failed automatic update still follows the next worktree edit", async (): Promise<void> => {
  const { page, diff, path } = await openWorktreeReview();

  await diff.getByText("First draft", { exact: true }).click();
  await writeFile(path, "Ready for review\n");
  await diff.getByRole("button", { name: en.git.updateChanges }).waitFor();

  let dropped: boolean = false;

  await page.route(
    "**/api/devices/*/rpc*",
    async (route: Route, request: Request): Promise<void> => {
      const { method }: { method: string } = request.postDataJSON();

      if (method === "git.diffFiles" && !dropped) {
        dropped = true;
        await route.abort();

        return;
      }

      await route.continue();
    },
  );

  await page.locator("header strong").filter({ hasText: "project" }).click();
  await expect.poll((): boolean => dropped).toBe(true);
  expect(await diff.getByText("First draft", { exact: true }).isVisible()).toBe(true);

  await writeFile(path, "Revised after feedback\n");
  await diff.getByText("Revised after feedback", { exact: true }).waitFor();
});

test("modifier keys alone keep updates paused after scrolling the diff", async (): Promise<void> => {
  const { page, diff, path } = await openWorktreeReview();
  const editor: Locator = page.getByRole("textbox", { name: /Message for / });
  const sentence: Locator = diff.getByText("First draft", { exact: true });
  const notice: Locator = diff.getByRole("button", { name: en.git.updateChanges });

  await editor.click();
  await wheelDownOneLine(sentence);
  await writeFile(path, "Ready to publish\n");
  await notice.waitFor();

  for (const key of ["Shift", "Control", "Alt", "Meta"]) {
    await page.keyboard.press(key);
    expect(await notice.isVisible(), key).toBe(true);
  }

  await editor.press("ArrowRight");
  await diff.getByText("Ready to publish", { exact: true }).waitFor();
});

test.each(["Control+f", "Meta+f"])(
  "%s keeps worktree updates paused or running regardless of keyboard focus",
  async (shortcut: string): Promise<void> => {
    const { page, diff, path } = await openWorktreeReview();
    const original: Locator = diff.getByText("First draft", { exact: true });
    const revised: Locator = diff.getByText("Revised draft", { exact: true });
    const notice: Locator = diff.getByRole("button", { name: en.git.updateChanges });

    await wheelDownOneLine(original);
    await page.keyboard.press(shortcut);
    await writeFile(path, "Revised draft\n");
    await notice.or(revised).waitFor();
    expect(await diff.locator(".diff-code").innerText()).toBe("First draft");
    expect(await notice.isVisible()).toBe(true);

    await page.locator("header strong").filter({ hasText: "project" }).click();
    await revised.waitFor();
    await diff.locator("header").getByRole("button", { name: en.git.openWorktree }).press(shortcut);
    await writeFile(path, "Final draft\n");
    await diff.getByText("Final draft", { exact: true }).waitFor();
    expect(await notice.isVisible()).toBe(false);
  },
);

test("selecting all while pressed in the diff keeps the selected text through an edit", async (): Promise<void> => {
  const { page, diff, path } = await openWorktreeReview();

  const selected = (): Promise<string | undefined> =>
    page.evaluate((): string | undefined => window.getSelection()?.toString());

  await diff.getByText("First draft", { exact: true }).hover();
  await page.mouse.down();
  await page.keyboard.press("Control+a");
  await expect.poll(selected).toContain("First draft");
  await writeFile(path, "Another edit\n");

  const notice: Locator = diff.getByRole("button", { name: en.git.updateChanges });

  await notice.or(diff.getByText("Another edit", { exact: true })).waitFor();
  await page.mouse.up();
  expect(await selected()).toContain("First draft");
});

test("a drag pauses updates until a new action outside the diff", async (): Promise<void> => {
  const { page, diff, path } = await openWorktreeReview();
  const title: Locator = page.locator("header strong").filter({ hasText: "project" });

  await writeFile(path, "Read this line\nStart dragging here\n");

  const line: Locator = diff.getByText("Start dragging here", { exact: true });

  const selected = (): Promise<string | undefined> =>
    page.evaluate((): string | undefined => window.getSelection()?.toString());

  await line.hover();
  await page.mouse.down();
  await title.hover();
  const selection: string | undefined = await selected();

  expect(selection).toContain("Read this line");
  await writeFile(path, "Changed during selection\n");
  await diff.getByRole("button", { name: en.git.updateChanges }).waitFor();
  expect(await selected()).toBe(selection);

  // The wheel targets the title while the same drag is still in progress.
  await page.mouse.wheel(0, await line.evaluate((element) => element.clientHeight));
  await page.mouse.up();
  await writeFile(path, "Read this line\nChanged after release\n");

  // Wait for the Git panel to see this round of changes.
  const added: string = "appendix.txt";

  await writeFile(join(dirname(path), added), "Appendix\n");
  await page.getByText(added, { exact: true }).waitFor();
  expect(await selected()).toBe(selection);
  expect(await line.isVisible()).toBe(true);
  expect(await diff.getByRole("button", { name: en.git.updateChanges }).isVisible()).toBe(true);

  await page.mouse.wheel(0, await line.evaluate((element) => element.clientHeight));
  await diff.getByText("Changed after release", { exact: true }).waitFor();

  // Some engines report the same selection again when the selected nodes change.
  expect(await selected()).toBeTruthy();

  await page.evaluate((): void => {
    document.dispatchEvent(new Event("selectionchange"));
  });

  await writeFile(path, "Continuing to follow\n");
  await diff.getByText("Continuing to follow", { exact: true }).waitFor();
});

test("the history menu keeps its commit after a branch moves", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench();
  const git: GitCommand = await gitRepoFixture(directory);

  await git("commit", "--allow-empty", "-m", "Start the book");
  const originalOid: string = (await git("rev-parse", "HEAD")).stdout.trim();

  await git("branch", "proofreading");
  await git("commit", "--allow-empty", "-m", "Revise the book");
  await writeFile(join(directory, chapterName), "Chapter draft\n");
  await page.goto("git");

  const original: Locator = page.getByRole("button", { name: /^Start the book/ });
  const latest: Locator = page.getByRole("button", { name: /^Revise the book/ });

  await original.getByText("proofreading").waitFor();
  await page.getByRole("tab", { name: en.common.files }).click();
  await page.getByRole("tab", { name: en.common.git }).click();
  await page.locator(".git-changes").getByText(chapterName, { exact: true }).hover();
  await page.getByRole("button", { name: `Stage ${chapterName}`, exact: true }).click();
  await page.getByRole("button", { name: `Unstage ${chapterName}`, exact: true }).waitFor();

  await git("branch", "-f", "proofreading", "HEAD");
  await page.getByRole("button", { name: en.git.refresh }).last().click();
  await latest.getByText("proofreading").waitFor();
  expect(await original.getByText("proofreading").count()).toBe(0);

  await original.click({ button: "right" });
  await page.getByRole("menuitem", { name: en.git.branchFromCommit }).click();
  await page.getByRole("dialog").getByText(originalOid, { exact: true }).waitFor();
});

test("moving to the next file, returning to Git and staging keep history rows unchanged", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench();
  const git: GitCommand = await gitRepoFixture(directory);

  await git("commit", "--allow-empty", "-m", "Begin the book");
  await writeFile(join(directory, "first.txt"), "First chapter\n");
  await writeFile(join(directory, "second.txt"), "Second chapter\n");
  await git("add", ".");
  await git("commit", "-m", "Add two chapters");
  await page.goto("git");
  await page.getByRole("button", { name: /^Add two chapters/ }).click();
  await page.locator(".diff-line").filter({ hasText: "Second chapter" }).waitFor();

  const reading: Locator = page.locator('button[aria-current="true"]');

  await reading.filter({ hasText: "first.txt" }).waitFor();

  const redrawnRows: JSHandle<() => number> = await page.evaluateHandle(
    observeRows,
    ".list-row:has(time)",
  );

  const countRedrawnRows = (): Promise<number> =>
    redrawnRows.evaluate((count: () => number): number => count());

  await page.getByRole("button", { name: en.git.nextFile }).click();
  await reading.filter({ hasText: "second.txt" }).waitFor();
  expect(await countRedrawnRows(), "commit rows redrawn while reading").toBe(0);

  // The change list can update before both reads that supply the history rows finish.
  const waitForRead = (method: "git.history" | "git.branches"): Promise<Request> =>
    page.waitForEvent("requestfinished", (request: Request): boolean => {
      const rpc: { method: string } | null = request.postDataJSON();

      return rpc?.method === method;
    });

  async function clickAndWaitForHistory(control: Locator): Promise<void> {
    await Promise.all([waitForRead("git.history"), waitForRead("git.branches"), control.click()]);
  }

  await page.getByRole("tab", { name: en.common.files }).click();
  await page.getByRole("tab", { name: en.common.files, selected: true }).waitFor();
  await writeFile(join(directory, chapterName), "Third chapter\n");
  await clickAndWaitForHistory(page.getByRole("tab", { name: en.common.git }));
  await page.locator(".git-changes").getByText(chapterName, { exact: true }).hover();
  expect.soft(await countRedrawnRows(), "commit rows redrawn on return to Git").toBe(0);

  const stage: Locator = page.getByRole("button", { name: `Stage ${chapterName}`, exact: true });

  await clickAndWaitForHistory(stage);

  await page
    .getByRole("button", { name: `Unstage ${chapterName}`, exact: true, disabled: false })
    .waitFor();

  expect(await countRedrawnRows(), "commit rows redrawn after staging").toBe(0);
});

// Cover both the 300 ms hover delay and the 200 ms dismissal delay.
const rosterObservationMs: number = 600;

async function expectTerminalDetails(roster: Locator, terminalNames: string[]): Promise<void> {
  const details: Locator = roster.getByRole("button", { name: /^Details · / });

  expect(await details.count()).toBe(terminalNames.length);

  for (const [index, terminal] of terminalNames.entries()) {
    const name: string = `Details · ${terminal}`;
    const expected: Locator = roster.getByRole("button", { name, exact: true, disabled: false });

    expect(await details.nth(index).and(expected).isVisible(), name).toBe(true);
  }
}

test("a workspace lists running terminals once and the bell keeps them collapsed", async ({
  signal,
}: TestContext): Promise<void> => {
  const { page, agent, workspaceId }: Workbench = await startWorkbench();

  await agent.sessions.create(
    {
      workspaceId,
      name: "Compile",
      command: String.raw`printf '\033]7501;state=working\007\033]777;notify;Compile;Pass 1\007'; exec cat`,
    },
    signal,
  );

  await agent.sessions.create(
    {
      workspaceId,
      name: "Lint",
      command: String.raw`printf '\033]7501;state=working\007'; exec cat`,
    },
    signal,
  );

  await page.goto("files");

  const project: Locator = page.getByRole("button", { name: "project", exact: true });
  const running: Locator = page.getByRole("button", { name: "project · 2 terminals running" });
  const reminder: Locator = page.getByRole("button", { name: "project · 1 notice" });
  const roster: Locator = page.getByRole("region", { name: "project", exact: true });
  const bell: Locator = page.getByRole("button", { name: /1 terminal with reminders/ });
  const focused: Locator = page.locator(":focus");

  await running.waitFor();
  await bell.waitFor();

  for (const { trigger, exitKey, expectedFocus } of [
    { trigger: running, exitKey: "Escape", expectedFocus: running },
    { trigger: reminder, exitKey: "Shift+Tab", expectedFocus: project },
  ]) {
    await trigger.focus();
    await page.keyboard.press("ArrowDown");
    await roster.getByRole("button").and(focused).waitFor();
    await page.keyboard.press("Shift+Tab");
    expect(await trigger.and(focused).isVisible()).toBe(true);
    await page.keyboard.press(exitKey);
    await roster.waitFor({ state: "hidden" });
    expect(await expectedFocus.and(focused).isVisible()).toBe(true);
  }

  await project.hover();
  await roster.waitFor();
  await expectTerminalDetails(roster, ["Compile", "Lint"]);
  await project.click();
  await roster.waitFor({ state: "hidden" });
  await page.waitForTimeout(rosterObservationMs);
  expect(await roster.isVisible()).toBe(false);

  await bell.hover();

  const bellRoster: Locator = page.getByRole("region", { name: en.status.all });

  await bellRoster
    .getByRole("button", { name: "Running 1", exact: true, expanded: false })
    .waitFor();

  await expectTerminalDetails(bellRoster, ["Compile"]);
});

interface Point {
  x: number;
  y: number;
}

async function readCenter(element: Locator): Promise<Point> {
  const box: Awaited<ReturnType<Locator["boundingBox"]>> = await element.boundingBox();

  assert.isNotNull(box);

  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

// Inject touch without changing the laptop's hover capability.
async function tapButtonPosition(touch: CDPSession, button: Locator): Promise<void> {
  const center: Point = await readCenter(button);

  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [center] });
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

test("tapping a reminder keeps its roster visible when the mouse hovers elsewhere", async ({
  signal,
}: TestContext): Promise<void> => {
  const { page, agent, workspaceId }: Workbench = await startWorkbench();

  await agent.sessions.create(
    {
      workspaceId,
      command: String.raw`printf '\033]7501;state=blocked:kind=question\007Continue?'; exec cat`,
    },
    signal,
  );

  await page.goto("files");

  const touch: CDPSession = await page.context().newCDPSession(page);
  const bell: Locator = page.getByRole("button", { name: /1 terminal with reminders/ });
  const reminder: Locator = page.getByRole("button", { name: /project · 1 waiting/ });

  for (const { trigger, title, otherTrigger } of [
    { trigger: bell, title: en.status.all, otherTrigger: reminder },
    { trigger: reminder, title: "project", otherTrigger: bell },
  ]) {
    const roster: Locator = page.getByRole("region", { name: title, exact: true });

    await page.getByRole("main").hover();
    await trigger.click({ trial: true });
    await tapButtonPosition(touch, trigger);
    await page.waitForTimeout(rosterObservationMs);
    expect(await roster.isVisible()).toBe(true);
    await otherTrigger.hover();
    await page.waitForTimeout(rosterObservationMs);
    expect(await roster.isVisible()).toBe(true);
    expect(await otherTrigger.getAttribute("aria-expanded")).toBe("false");
    await page.keyboard.press("Escape");
    await roster.waitFor({ state: "hidden" });
  }
});

test("moving through a workspace context menu cannot start a roster hover", async ({
  signal,
}: TestContext): Promise<void> => {
  const { page, agent, workspaceId }: Workbench = await startWorkbench();

  await agent.sessions.create(
    {
      workspaceId,
      command: String.raw`printf '\033]7501;state=working\007'; exec cat`,
    },
    signal,
  );

  await page.goto("files");
  await page.getByRole("button", { name: "project · 1 terminal running" }).waitFor();

  const project: Locator = page.getByRole("button", { name: "project", exact: true });
  const roster: Locator = page.getByRole("region", { name: "project", exact: true });
  const menu: Locator = page.getByRole("menu");

  await project.click({ button: "right" });
  await menu.getByRole("menuitem", { name: en.common.rename }).hover();

  // Dismiss after the row's leave delay but before a hover could open its roster.
  const dismissMenuAfterMs: number = 250;

  await page.waitForTimeout(dismissMenuAfterMs);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  await page.waitForTimeout(rosterObservationMs);
  expect(await roster.isVisible()).toBe(false);
  await project.hover();
  await roster.waitFor();
  await page.getByRole("main").hover();
  await roster.waitFor({ state: "hidden" });
});

test("a workspace count opens a new reminder while the visible rows stay fixed", async ({
  signal,
}: TestContext): Promise<void> => {
  const { page, agent, workspaceId }: Workbench = await startWorkbench();

  await agent.sessions.create(
    {
      workspaceId,
      name: "Build",
      command: String.raw`printf '\033]7501;state=working\007'; exec cat`,
    },
    signal,
  );

  const pending: Session = await agent.sessions.create(
    {
      workspaceId,
      command: String.raw`read start; printf '\033]7501;state=blocked:kind=question\007Continue?'; exec cat`,
    },
    signal,
  );

  await page.goto("files");
  await page.getByRole("button", { name: "project · 1 terminal running" }).hover();

  const roster: Locator = page.getByRole("region", { name: "project", exact: true });

  await roster.getByRole("button", { name: "Details · Build" }).waitFor();

  await agent.sessions.send(
    { workspaceId, sessionId: pending.id, input: { type: "key", key: "Enter" } },
    signal,
  );

  await roster.getByRole("button", { name: "1 more waiting" }).waitFor();
  await expectTerminalDetails(roster, ["Build"]);
  await page.getByRole("button", { name: "project · 1 waiting" }).click();
  await page.waitForURL(`terminal?session=${pending.id}`);
  await page.waitForTimeout(rosterObservationMs);
  expect(await roster.isVisible()).toBe(false);

  const project: Locator = page.getByRole("button", { name: "project", exact: true });

  await project.hover();
  await page.waitForTimeout(rosterObservationMs);
  expect(await roster.isVisible()).toBe(false);
  await page.getByRole("main").hover();
  await project.hover();
  await roster.waitFor();
});

test("a tap cannot switch between the running dot and workspace when status changes", async ({
  signal,
}: TestContext): Promise<void> => {
  const { page, agent, directory }: Workbench = await startWorkbench();
  const folder: string = join(directory, "../other");

  await mkdir(folder);

  const workspace: Workspace = await agent.metadata.add(folder);

  const session: Session = await agent.sessions.create(
    {
      workspaceId: workspace.id,
      command: String.raw`
        printf '\033]7501;state=working\007'
        read stop
        printf '\033]7501;state=blocked:kind=question\007'
        read restart
        printf '\033]7501;state=working\007'
        exec cat
      `,
    },
    signal,
  );

  const touch: CDPSession = await page.context().newCDPSession(page);

  await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await page.setViewportSize(phoneViewport);
  await page.goto("files");
  await page.getByRole("button", { name: en.shell.expandSidebar }).click();

  const dot: Locator = page.getByRole("button", { name: "other · 1 terminal running" });

  // Wait for the mobile sidebar to finish sliding into view before reading coordinates.
  await dot.click({ trial: true });

  const center: Point = await readCenter(dot);
  const originalUrl: string = page.url();

  for (const state of ["hidden", "visible"] as const) {
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [center] });

    await agent.sessions.send(
      { workspaceId: workspace.id, sessionId: session.id, input: { type: "key", key: "Enter" } },
      signal,
    );

    await dot.waitFor({ state });
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForTimeout(rosterObservationMs);
    expect(page.url()).toBe(originalUrl);
    expect(await page.getByRole("menu").isVisible()).toBe(false);
    expect(await page.getByRole("dialog", { name: "other" }).isVisible()).toBe(false);
  }
});

test("Escape dismisses the roster before a waiting program receives the next Escape", async ({
  signal,
}): Promise<void> => {
  const workbench = await startWorkbench();
  const { agent, page, workspaceId, directory } = workbench;

  await openTerminal(workbench, signal);

  await agent.sessions.create(
    {
      workspaceId,
      name: "Approval",
      command:
        "stty raw -echo && printf '\\033]7501;state=blocked:kind=question\\007Continue?' && exec cat > answers",
    },
    signal,
  );

  await page.getByRole("button", { name: /1 terminal with reminders/ }).click();
  const roster = page.getByRole("region", { name: en.status.all });

  await roster.waitFor();
  await page.locator(".xterm-screen").getByText("Continue?").waitFor();
  await page.locator(".xterm textarea:focus").waitFor({ state: "attached" });

  await page.keyboard.press("Escape");
  await roster.waitFor({ state: "hidden" });
  await page.keyboard.press("a");
  await page.keyboard.press("Escape");
  await page.keyboard.press("b");

  const received = (): Promise<Buffer> => readFile(join(directory, "answers"));
  const escape = "\x1b";

  await expect.poll(async () => (await received()).includes("b")).toBe(true);

  expect(await received(), "bytes received by the waiting program").toEqual(
    Buffer.from(`a${escape}b`),
  );
});

test("after a disconnect the upload counter and menu include all missing files", async (): Promise<void> => {
  const { agent, page, directory } = await startWorkbench();
  const names = Array.from({ length: 12 }, (_, index) => `chapter-${index + 1}.txt`);
  const delivered = 2;
  let started = 0;

  await page.goto("files");

  await page.route("**/api/channels/*/content*", async (route) => {
    started++;
    if (started === delivered + 1) {
      await agent.close();
    }

    await route.continue();
  });

  await page
    .getByLabel(en.files.uploadPicker)
    .setInputFiles(
      names.map((name) => ({ name, mimeType: "text/plain", buffer: Buffer.from(name) })),
    );

  const dialog = page.getByRole("dialog");

  await dialog.getByRole("button", { name: en.common.upload, exact: true }).click();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  const entry = page.getByRole("button", { name: /^Upload · / });

  await entry.click();
  const listed = await page.getByRole("menu").innerText();
  const expected = names.slice(delivered);

  expect((await readdir(directory)).sort()).toEqual(names.slice(0, delivered));

  expect
    .soft(
      names.filter((name) => listed.includes(name)),
      "files listed in the upload menu",
    )
    .toEqual(expected);

  expect(Number.parseInt(await entry.innerText(), 10), "files reported in the toolbar").toBe(
    expected.length,
  );
});

// Blink reports a coarse primary pointer and a secondary mouse on some touch devices.
const coarsePointer: number = 2;
const finePointer: number = 4;
const hoverNone: number = 1;
const hoverSupported: number = 2;

const tabletWithMouseSettings: string = [
  `primaryPointerType=${coarsePointer}`,
  `availablePointerTypes=${coarsePointer | finePointer}`,
  `primaryHoverType=${hoverNone}`,
  `availableHoverTypes=${hoverSupported}`,
].join(",");

const tabletWithMouseOptions: LaunchOptions = {
  args: [`--blink-settings=${tabletWithMouseSettings}`],
};

for (const { resized, portrait, landscape, visibleHeight } of [
  {
    resized: "both viewports",
    portrait: { width: 400, height: 715 },
    landscape: { width: 776, height: 74 },
    visibleHeight: 74,
  },
  {
    resized: "only the visual viewport",
    portrait: { width: 393, height: 793 },
    landscape: { width: 852, height: 393 },
    visibleHeight: 130,
  },
]) {
  test(`rotating with a keyboard that shrinks ${resized} keeps terminal input visible`, async ({
    signal,
  }: TestContext): Promise<void> => {
    const workbench: Workbench = await startWorkbench(tabletWithMouseOptions);
    const { page }: Workbench = workbench;
    const touch: CDPSession = await page.context().newCDPSession(page);

    await page.setViewportSize(portrait);
    const pane: Locator = await openTerminal(workbench, signal);
    const editor: Locator = pane.locator("textarea:focus");

    await tapButtonPosition(touch, pane);
    await editor.waitFor({ state: "attached" });

    // The first landscape measurement can already exclude the open keyboard.
    if (visibleHeight !== landscape.height) {
      await page.evaluate((height: number): void => {
        Object.defineProperty(window.visualViewport, "height", { value: height });
      }, visibleHeight);
    }

    await page.setViewportSize(landscape);
    const tabKey: Locator = page.getByRole("button", { name: "TAB", exact: true });

    await expect.poll((): Promise<boolean> => isInView(tabKey)).toBe(true);

    const cursorVisible = (): Promise<boolean> =>
      editor.evaluate((input: Element): boolean => {
        const cursor: DOMRect = input.getBoundingClientRect();

        const terminal: DOMRect | undefined = input
          .closest(".terminal-canvas")
          ?.getBoundingClientRect();

        return !!terminal && cursor.top >= terminal.top && cursor.bottom <= terminal.bottom;
      });

    await expect.poll(cursorVisible).toBe(true);
    await page.keyboard.insertText("你");
    await pane.getByText("Original pane你").waitFor();
  });
}

async function openComposerAndHoldSnapshot(page: Page, open: () => Promise<void>): Promise<Route> {
  let snapshot: Route | undefined;

  await page.route(
    "**/api/devices/*/rpc*",
    async (route: Route, request: Request): Promise<void> => {
      const { method }: { method: string } = request.postDataJSON();

      if (method === "sessions.snapshot" && !snapshot) {
        snapshot = route;

        return;
      }

      await route.continue();
    },
  );

  await open();
  await expect.poll((): boolean => !!snapshot).toBe(true);
  assert.isDefined(snapshot);

  return snapshot;
}

test("the compose shortcut keeps the draft focused in a narrow desktop window", async ({
  signal,
}: TestContext): Promise<void> => {
  const workbench: Workbench = await startWorkbench();
  const { page }: Workbench = workbench;

  await page.setViewportSize({ width: 900, height: 800 });
  await openTerminal(workbench, signal);

  const editor: Locator = page.getByRole("textbox", { name: /^Draft for / });

  const snapshot: Route = await openComposerAndHoldSnapshot(page, () =>
    page.keyboard.press("Control+Shift+Enter"),
  );

  expect(await editor.and(page.locator(":focus")).count()).toBe(1);
  expect(await editor.isEditable()).toBe(false);
  await page.keyboard.type("early");
  expect(await editor.inputValue()).toBe("");

  await snapshot.continue();
  await expect.poll((): Promise<boolean> => editor.isEditable()).toBe(true);

  const draft: string = "Check the outline";

  await page.keyboard.type(draft);
  expect(await editor.inputValue()).toBe(draft);
});

test("the phone composer waits for a tap on first use and focuses a reopened draft", async ({
  signal,
}: TestContext): Promise<void> => {
  const workbench: Workbench = await startWorkbench(tabletWithMouseOptions);
  const { page }: Workbench = workbench;
  const touch: CDPSession = await page.context().newCDPSession(page);

  await page.setViewportSize(phoneViewport);
  await openTerminal(workbench, signal);

  const editor: Locator = page.getByRole("textbox", { name: /^Draft for / });
  const focusedEditor: Locator = editor.and(page.locator(":focus"));
  const draft: string = "Check the outline";

  await page.locator(".xterm textarea:focus").waitFor({ state: "attached" });

  // A key can arrive before the browser moves focus out of the covered terminal.
  const terminalFocusOnClick: JSHandle<boolean[]> = await page.evaluateHandle((): boolean[] => {
    const input: Element | null = document.activeElement;
    const focused: boolean[] = [];

    document.addEventListener(
      "click",
      (): void => {
        focused.push(document.activeElement === input);
      },
      { once: true },
    );

    return focused;
  });

  const snapshot: Route = await openComposerAndHoldSnapshot(page, () =>
    tapButtonPosition(touch, page.getByRole("button", { name: en.terminal.compose })),
  );

  expect(await terminalFocusOnClick.jsonValue()).toEqual([false]);
  expect(await editor.isEditable()).toBe(false);
  expect(await focusedEditor.count()).toBe(0);

  await snapshot.continue();
  await expect.poll((): Promise<boolean> => editor.isEditable()).toBe(true);
  expect(await focusedEditor.count()).toBe(0);
  await tapButtonPosition(touch, editor);
  await focusedEditor.waitFor();
  await page.keyboard.type(draft);
  expect(await editor.inputValue()).toBe(draft);

  await tapButtonPosition(touch, page.getByRole("button", { name: en.terminal.composeClose }));
  await editor.waitFor({ state: "detached" });
  await tapButtonPosition(touch, page.getByRole("button", { name: en.terminal.composeDraft }));
  await focusedEditor.waitFor();
  expect(await editor.inputValue()).toBe(draft);
});

test("a tablet with a mouse keeps the commit draft when switching Git layouts", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench(tabletWithMouseOptions);
  const git: GitCommand = await gitRepoFixture(directory);

  await git("commit", "--allow-empty", "-m", "Begin the book");
  await writeFile(join(directory, "chapter.txt"), "Chapter one\n");

  const desktopWidth: number = 960;
  const tabletHeight: number = 820;

  await page.setViewportSize({ width: desktopWidth - 1, height: tabletHeight });
  await page.goto("git");
  await page.getByRole("button", { name: en.shell.expandTools }).click();
  await page.getByRole("button", { name: /^Changes/ }).waitFor();

  const message: Locator = page.getByRole("textbox", { name: /main/ });
  const draft: string = "Add the opening chapter";

  await message.fill(draft);
  const commit: Locator = page.getByRole("button", { name: en.git.commit, exact: true });

  expect(await commit.isDisabled()).toBe(true);
  await page.setViewportSize({ width: desktopWidth, height: tabletHeight });
  await page.getByRole("button", { name: /^Begin the book/ }).waitFor();
  expect(await message.inputValue()).toBe(draft);
  expect(await commit.isDisabled()).toBe(true);
});

test("one click commits the current spelling during IME composition", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench();
  const git: GitCommand = await gitRepoFixture(directory);

  await writeFile(join(directory, "greeting.txt"), "你好\n");
  await git("add", "greeting.txt");
  await page.goto("git");
  await page.getByText("Staged changes 1", { exact: true }).waitFor();

  const message: Locator = page.getByPlaceholder(en.git.commitPlaceholder);
  const keyboard: CDPSession = await page.context().newCDPSession(page);
  const spelling: string = "nihao";

  await message.focus();

  await keyboard.send("Input.imeSetComposition", {
    text: spelling,
    selectionStart: spelling.length,
    selectionEnd: spelling.length,
  });

  expect(await message.inputValue()).toBe(spelling);

  const commit: Locator = page.getByRole("button", { name: en.git.commit, exact: true });
  const center: Point = await readCenter(commit);

  await page.mouse.move(center.x, center.y);
  await page.mouse.down();
  await page.mouse.up();

  const readCommitMessages = async (): Promise<string> =>
    (await git("log", "--all", "--format=%B")).stdout.trim();

  await expect.poll(readCommitMessages).toBe(spelling);
});

test("Git shows the staged count beside the page range only when the staged group is elsewhere", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench();
  const git: GitCommand = await gitRepoFixture(directory);

  await writeFile(join(directory, "abstract.txt"), "Summary\n");
  await git("add", "abstract.txt");
  for (let chapter = 1; chapter <= agentLimits.listPageEntries; chapter++) {
    await writeFile(join(directory, `chapter-${chapter}.txt`), `Chapter ${chapter}\n`);
  }

  await page.goto("git");
  const message: Locator = page.getByPlaceholder(en.git.commitPlaceholder);
  const commit: Locator = page.getByRole("button", { name: en.git.commit, exact: true });
  const staged: Locator = page.getByText("Staged changes 1", { exact: true });
  const total: Locator = page.getByText(/ · 1 staged$/);
  const draft: string = "Add the abstract";

  await staged.waitFor();
  await message.pressSequentially(draft);
  expect(await total.isVisible()).toBe(false);
  await expect.poll((): Promise<boolean> => commit.isEnabled()).toBe(true);

  await page.getByRole("button", { name: en.git.nextPage }).click();
  await total.waitFor();
  expect(await staged.isVisible()).toBe(false);
  expect(await message.inputValue()).toBe(draft);
  await expect.poll((): Promise<boolean> => commit.isEnabled()).toBe(true);
});

test("touch Git hides the commit form only while files are checked", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench(tabletWithMouseOptions);
  const git: GitCommand = await gitRepoFixture(directory);

  await writeFile(join(directory, "outline.txt"), "Outline\n");
  await git("add", "outline.txt");
  await writeFile(join(directory, "intro.txt"), "Introduction\n");
  await writeFile(join(directory, "ending.txt"), "Conclusion\n");
  await page.setViewportSize(phoneViewport);
  await page.goto("git");

  const tools: Locator = page.getByRole("button", { name: en.shell.expandTools });
  const message: Locator = page.getByPlaceholder(en.git.commitPlaceholder);
  const commit: Locator = page.getByRole("button", { name: en.git.commit, exact: true });
  const draft: string = "  Outline the book\n\nInclude the introduction and conclusion.  ";

  await tools.click();
  await message.fill(draft);
  await page.getByText("intro.txt", { exact: true }).click();
  await tools.click();
  expect(await message.inputValue()).toBe(draft);
  await expect.poll((): Promise<boolean> => commit.isEnabled()).toBe(true);

  await page.evaluate((): void => {
    Object.defineProperty(window, "sessionStorage", {
      get(): never {
        throw new DOMException("Storage disabled", "SecurityError");
      },
    });
  });

  const unsaved: string = draft + "Check the outline.";
  const warning: Locator = page.getByRole("alert").filter({ hasText: en.terminal.draftNotSaved });

  await message.fill(unsaved);
  await warning.waitFor();
  await page.getByRole("button", { name: "Git actions for intro.txt" }).click();
  await page.getByRole("menuitem", { name: en.common.multiSelect }).click();
  expect(await message.isVisible()).toBe(false);
  expect(await commit.isVisible()).toBe(false);
  expect(await warning.isVisible()).toBe(true);

  await page.getByRole("checkbox", { name: "Select ending.txt in Unstaged changes" }).click();
  expect(await message.isVisible()).toBe(false);
  expect(await commit.isVisible()).toBe(false);

  await page.getByRole("button", { name: "Stage 2 selected" }).click();
  await page.getByText("Staged changes 3", { exact: true }).waitFor();
  expect(await message.inputValue()).toBe(unsaved);
  expect(await warning.isVisible()).toBe(true);
  await expect.poll((): Promise<boolean> => commit.isEnabled()).toBe(true);
});

test("touch Git sync requires a separate click and respects pull cancellation", async ({
  signal,
}: TestContext): Promise<void> => {
  const { agent, workspaceId, page, directory }: Workbench =
    await startWorkbench(tabletWithMouseOptions);

  const git: GitCommand = await gitRepoFixture(directory);
  const remote: string = resolve(directory, "..", "remote.git");

  await git("init", "--bare", remote);
  await git("remote", "add", "origin", remote);
  await git("config", "push.default", "current");
  await git("commit", "--allow-empty", "-m", "Begin the book");
  await agent.sessions.create({ workspaceId, command: askTwice }, signal);

  const writes: GitWriteMethod[] = [];

  page.on("request", (request: Request): void => {
    if (!new URL(request.url()).pathname.endsWith("/rpc")) {
      return;
    }

    const { method }: { method: unknown } = request.postDataJSON();

    if (isGitWriteMethod(method)) {
      writes.push(method);
    }
  });

  await page.setViewportSize(phoneViewport);
  await page.goto("git");
  await page.getByRole("button", { name: /1 terminal with reminders/ }).waitFor();
  await page.getByRole("button", { name: en.shell.expandTools }).click();

  const menu: Locator = page.getByRole("button", { name: en.git.remoteActions });
  const pull: Locator = page.getByRole("menuitem", { name: en.git.pull, exact: true });
  const push: Locator = page.getByRole("menuitem", { name: en.git.push, exact: true });

  await menu.hover();
  expect(await page.getByRole("button", { name: /^(Pull|Push)\b/ }).count()).toBe(0);
  await page.mouse.down();
  await push.hover();

  // Hold long enough for the menu's built-in drag-to-select gesture.
  const longPressMs: number = 500;

  await page.waitForTimeout(longPressMs);
  await page.mouse.up();
  expect(writes).toEqual([]);

  const confirmation: Promise<string> = page
    .waitForEvent("dialog")
    .then(async (dialog: Dialog): Promise<string> => {
      await dialog.dismiss();

      return dialog.message();
    });

  await pull.click();
  expect(await confirmation).toContain(en.git.pullConfirm);
  await menu.click();
  await push.waitFor();
  await page.getByRole("menuitem", { name: en.git.fetch, exact: true }).waitFor();
  await page.getByRole("menuitem", { name: "Fetch · origin", exact: true }).waitFor();
  expect(writes).toEqual([]);

  await push.click();
  const localHead: string = (await git("rev-parse", "HEAD")).stdout;

  await expect
    .poll(
      async (): Promise<string> => (await git("-C", remote, "rev-parse", "refs/heads/main")).stdout,
    )
    .toBe(localHead);

  expect(writes).toEqual(["git.push"]);
});

test("stage all leaves a nested worktree and dirty submodule in the change list", async (): Promise<void> => {
  const { page, directory } = await startWorkbench();
  const git = await gitRepoFixture(directory);
  const module = join(directory, "module");

  await mkdir(module);
  const inModule = await gitRepoFixture(module);

  await inModule("commit", "--allow-empty", "-m", "Begin the module");
  await git("add", "module");
  await git("commit", "-m", "Include the module");
  await git("worktree", "add", "draft");
  await writeFile(join(module, "part.txt"), "Unfinished part\n");
  await writeFile(join(directory, "notes.txt"), "Finished notes\n");
  await page.goto("git");
  await page.getByText(en.git.worktreeChanges).hover();
  const stageAll = page.getByRole("button", { name: en.git.stageAll, exact: true });

  expect(await stageAll.isEnabled(), en.git.stageAll).toBe(true);
  await stageAll.click();
  await page.getByRole("button", { name: /^notes\.txt · Staged changes/ }).waitFor();
  expect((await git("diff", "--cached", "--name-only")).stdout).toBe("notes.txt\n");
  await page.getByRole("button", { name: /^draft\/ · Unstaged changes/ }).waitFor();
  await page.getByRole("button", { name: /^module · Unstaged changes/ }).waitFor();
  await page.getByText(en.git.worktreeChanges).hover();
  expect(await stageAll.isDisabled()).toBe(true);
});

test.runIf(process.platform === "linux")(
  "a non-UTF-8 path blocks unstage all but other files can still be staged",
  async (): Promise<void> => {
    const { page, directory } = await startWorkbench();
    const git = await gitRepoFixture(directory);
    const unreadable = Buffer.concat([Buffer.from(directory + "/"), Buffer.from([0xff])]);

    await writeFile(unreadable, "Imported notes\n");
    await writeFile(join(directory, "notes.txt"), "First draft\n");
    await git("add", ".");
    await writeFile(unreadable, "New import\n");
    await writeFile(join(directory, "notes.txt"), "Revised draft\n");
    await page.goto("git");
    await page.getByText(/^Staged changes/).hover();
    const unstageAll = page.getByRole("button", { name: en.git.unstageAll, exact: true });

    expect(await unstageAll.isDisabled()).toBe(true);
    await page.getByText(en.git.worktreeChanges).hover();
    const stageAll = page.getByRole("button", { name: en.git.stageAll, exact: true });

    expect(await stageAll.isEnabled(), en.git.stageAll).toBe(true);
    await stageAll.click();

    await expect.poll(async () => (await git("show", ":notes.txt")).stdout).toBe("Revised draft\n");
    expect((await git("diff")).stdout).toContain("+New import");
  },
);

function isInView(line: Locator): Promise<boolean> {
  return line.evaluate((element) => {
    const { left, top, width, height } = element.getBoundingClientRect();

    return element.contains(document.elementFromPoint(left + width / 2, top + height / 2));
  });
}

test("a save conflict shows distant changes together and reveals a search match between them", async (): Promise<void> => {
  const { page, directory } = await startWorkbench();
  const path = join(directory, "items.txt");
  const lineCount = 300;
  const items = Array.from({ length: lineCount }, (_, index) => `Item ${index + 1}`).join("\n");

  await writeFile(path, items);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("files?file=items.txt");
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("Shift+End");
  await page.keyboard.type("Draft heading");
  await writeFile(path, items.replace("Item 250", "Updated on disk"));
  await page.keyboard.press("Control+s");
  const dialog = page.getByRole("dialog");
  const comparison = dialog.locator(".cm-content");

  await expect.poll(() => isInView(comparison.getByText("Draft heading"))).toBe(true);
  await expect.poll(() => isInView(comparison.getByText("Updated on disk"))).toBe(true);
  await dialog.getByRole("button", { name: en.files.findInDraft }).click();
  const search = dialog.getByRole("textbox", { name: en.editor.Find, exact: true });

  await search.fill("Item 120");
  await dialog.getByRole("button", { name: en.editor.all, exact: true }).click();
  await expect.poll(() => isInView(comparison.getByText("Item 120"))).toBe(true);

  await search.fill("Item 295");
  await dialog.getByRole("button", { name: en.editor.next, exact: true }).click();
  await expect.poll(() => isInView(comparison.getByText("Item 295"))).toBe(true);
});

test("a wide Markdown table scrolls on a phone and keeps short cell text on one line", async (): Promise<void> => {
  const { page, directory } = await startWorkbench();

  const schedule = [
    "| 上午 | 中午 | 下午 | 傍晚 | 夜间 | 午夜 | 凌晨 | 清晨 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    "| 第一组 | 第二组 | 第三组 | 第四组 | 第五组 | 第六组 | 第七组 | 第八组 |",
  ];

  await writeFile(join(directory, "schedule.md"), schedule.join("\n"));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("files?file=schedule.md");
  await page.getByRole("button", { name: en.files.previewMarkdown }).click();
  const table = page.locator(".markdown-preview table");

  const scrollDistance = await table.evaluate((element) => {
    element.scrollLeft = element.scrollWidth;

    return element.scrollLeft;
  });

  expect.soft(scrollDistance).toBeGreaterThan(0);

  const cellLines = await table.locator("td").evaluateAll((cells) =>
    cells.map((cell) => {
      const range = document.createRange();

      range.selectNodeContents(cell);

      return range.getClientRects().length;
    }),
  );

  expect(cellLines).toEqual(Array<number>(8).fill(1));
});

test("a short desktop pane shows the question on a taller device's last row", async ({
  signal,
}): Promise<void> => {
  const { agent, page, workspaceId } = await startWorkbench();
  const desktop = { width: 1280, height: 500 };
  const phone = { cols: 45, rows: 45 };

  const session = await agent.sessions.create(
    {
      workspaceId,
      command: "printf 'Ready'; read answer; seq 1 100; printf 'Continue?'; exec cat",
    },
    signal,
  );

  const target = { workspaceId, sessionId: session.id };

  await page.setViewportSize(desktop);
  await page.goto(`terminal?session=${session.id}`);
  const screen = page.locator(".xterm-screen");

  await screen.getByText("Ready").waitFor();
  await agent.sessions.resize({ ...target, ...phone }, signal);
  await agent.sessions.send({ ...target, input: { type: "key", key: "Enter" } }, signal);

  const visible = (): Promise<boolean> =>
    screen.getByText("Continue?").evaluate((question) => {
      const pane = question.closest(".terminal-canvas")!.getBoundingClientRect();
      const text = question.getBoundingClientRect();

      return text.top >= pane.top && text.bottom <= pane.bottom;
    });

  await expect.poll(visible, { message: "question within the desktop pane" }).toBe(true);
  expect(await agent.sessions.snapshot(target)).toMatchObject(phone);
});

test("selecting a workspace offline fits the terminal on return but leaves its question unread", async ({
  signal,
}): Promise<void> => {
  const { agent, page, workspaceId } = await startWorkbench();

  const session = await agent.sessions.create(
    {
      workspaceId,
      command: String.raw`
        printf 'Ready.'
        read start
        printf '\033]7501;state=blocked:kind=question\007Continue?'
        exec cat
      `,
    },
    signal,
  );

  const path = `terminal?session=${session.id}`;
  const target = { workspaceId, sessionId: session.id };
  const bell = page.locator(".reminder-bell .status-count");

  await page.goto(path);
  await page.locator(".xterm-screen").getByText("Ready.").waitFor();
  await page.getByRole("button", { name: en.shell.deviceWorkspaces, exact: true }).click();
  await page.waitForURL("**/devices");
  await agent.sessions.send({ ...target, input: { type: "key", key: "Enter" } });
  await expect.poll(() => bell.getAttribute("data-hollow")).toBe("false");

  const wideScreen = { cols: 160, rows: 45 };

  await agent.sessions.resize({ ...target, ...wideScreen });
  agent.socket!.terminate();
  await page.locator(`button[aria-description="${en.common.offline}"]`).waitFor();
  await page.getByRole("button", { name: "project", exact: true }).click();
  await page.waitForURL(path);

  const terminalColumns = async (): Promise<number | undefined> => {
    const snapshot = await agent.sessions.snapshot(target);

    return snapshot.reason === "full" ? snapshot.cols : undefined;
  };

  const question = page.locator(".terminal-canvas").filter({ hasText: "Continue?" });

  await question.waitFor();
  await expect.poll(terminalColumns).toBeLessThan(wideScreen.cols);
  expect(await bell.getAttribute("data-hollow")).toBe("false");
  await question.click();
  await expect.poll(() => bell.getAttribute("data-hollow")).toBe("true");
});

const askTwice = String.raw`
  printf '\033]7501;state=blocked:kind=permission\007Approve?'
  read approval
  printf '\033]7501;state=blocked:kind=question\007Continue?'
  exec cat
`;

test("switching back to an unavailable terminal cannot visit a later question", async ({
  signal,
}): Promise<void> => {
  const { agent, page, workspaceId } = await startWorkbench();

  const session = await agent.sessions.create({ workspaceId, command: askTwice }, signal);

  const mobile = { width: 412, height: 892 };
  const bell = page.locator(".reminder-bell .status-count");

  await page.setViewportSize(mobile);
  await page.goto(`files?session=${session.id}`);
  await expect.poll(() => bell.getAttribute("data-hollow")).toBe("false");

  // Keep the device online. The program's next report will restore the available row.
  const target = { workspaceId, sessionId: session.id };
  const [current] = agent.sessions.list(workspaceId).sessions;

  agent.socket!.send(
    JSON.stringify({
      type: "sessions.changed",
      ...target,
      info: {
        name: session.name,
        state: session.state,
        webStatus: "unavailable",
        status: current?.status,
      },
    }),
  );

  await expect.poll(() => bell.getAttribute("data-hollow")).toBe("true");
  await page.getByRole("button", { name: en.shell.switchToTerminal }).click();
  await agent.sessions.send({ ...target, input: { type: "key", key: "Enter" } });
  const question = page.locator(".terminal-canvas").filter({ hasText: "Continue?" });

  await question.waitFor();
  await expect.poll(() => bell.getAttribute("data-hollow")).toBe("false");
  await question.click();
  await expect.poll(() => bell.getAttribute("data-hollow")).toBe("true");
});

test.for(["keyboard", "clipboard"])(
  "delayed %s input does not visit a question that arrives before delivery",
  async (source, { signal }): Promise<void> => {
    const { agent, page, workspaceId } = await startWorkbench();
    const session = await agent.sessions.create({ workspaceId, command: askTwice }, signal);
    const bell = page.locator(".reminder-bell .status-count");
    const hollow = (): Promise<string | null> => bell.getAttribute("data-hollow");
    const screen = page.locator(".xterm-screen");
    let deliver: (() => void | Promise<void>) | undefined;

    await page.goto("files");
    await expect.poll(hollow).toBe("false");

    if (source === "keyboard") {
      const connection = new Promise<void>((resolve) => {
        deliver = resolve;
      });

      await page.route("**/api/devices/*/channels*", async (route) => {
        const request: { kind: string } = route.request().postDataJSON();

        if (request.kind === "terminal.attach") {
          await connection;
        }

        await route.continue();
      });
    } else {
      const clipboard = await page.evaluateHandle(() => {
        let supply: ((text: string) => void) | undefined;

        navigator.clipboard.readText = () =>
          new Promise<string>((resolve) => {
            supply = resolve;
          });

        return (text: string): void => {
          if (!supply) {
            throw new Error("Paste did not request the clipboard");
          }

          supply(text);
        };
      });

      deliver = () => clipboard.evaluate((supply) => supply("x"));
    }

    await page.locator(".reminder-bell").click();
    await expect.poll(hollow).toBe("true");

    if (source === "keyboard") {
      await page.keyboard.type("x");
    } else {
      await screen.getByText("Approve?").waitFor();
      await page.locator(".terminal-canvas").click({ button: "right" });
      await page.getByRole("menuitem", { name: en.terminal.paste, exact: true }).click();
    }

    await agent.sessions.send({
      workspaceId,
      sessionId: session.id,
      input: { type: "key", key: "Enter" },
    });

    await expect.poll(hollow).toBe("false");
    assert.isDefined(deliver);
    await deliver();
    await screen.getByText("Continue?x").waitFor();
    expect(await hollow()).toBe("false");
    await page.locator(".xterm textarea:focus").waitFor({ state: "attached" });
    await page.keyboard.type("y");
    await screen.getByText("Continue?xy").waitFor();
    await expect.poll(hollow).toBe("true");
  },
);

test("wheeling back to the last clipped row releases queued output", async ({
  signal,
}): Promise<void> => {
  const { agent, page, workspaceId } = await startWorkbench();
  const phone = { cols: 45, rows: 45 };

  const session = await agent.sessions.create(
    {
      workspaceId,
      command:
        "printf 'Ready'; read start; seq 1 40; read answer; seq 41 100; printf 'Finished'; exec cat",
    },
    signal,
  );

  const target = { workspaceId, sessionId: session.id };

  const enter = () =>
    agent.sessions.send({ ...target, input: { type: "key", key: "Enter" } }, signal);

  const screen = page.locator(".xterm-screen");
  const finished = screen.getByText("Finished");
  const pane = page.locator(".terminal-canvas");
  const reading = page.getByRole("button", { name: en.terminal.bottom });
  const paneTop = (): Promise<number> => pane.evaluate((element) => element.scrollTop);
  let output = "";

  page.on("websocket", (socket) => {
    socket.on("framereceived", ({ payload }) => {
      if (Buffer.isBuffer(payload)) {
        output += payload.toString();
      }
    });
  });

  await page.setViewportSize({ width: 1280, height: 500 });
  await page.goto(`terminal?session=${session.id}`);
  await screen.getByText("Ready").waitFor();
  await agent.sessions.resize({ ...target, ...phone }, signal);
  await enter();
  await screen.getByText("40", { exact: true }).waitFor();
  await expect.poll(paneTop).toBeGreaterThan(0);
  await screen.hover();

  const clippedHeight = await pane.evaluate(
    (element) => element.scrollHeight - element.clientHeight,
  );

  await page.mouse.wheel(0, -clippedHeight);
  await reading.waitFor();
  await enter();
  await expect.poll(() => output).toContain("Finished");

  // On a touchscreen with a mouse, xterm still reports a swipe as a gesture.
  await screen.evaluate((element, translationY) => {
    const change = new Event("-xterm-gesturechange", { cancelable: true });

    element.dispatchEvent(Object.assign(change, { translationX: 0, translationY }));
  }, -clippedHeight);

  expect(await paneTop()).toBe(clippedHeight);
  expect(await reading.isVisible()).toBe(true);
  expect(await finished.count()).toBe(0);
  await page.mouse.wheel(0, -clippedHeight);
  await expect.poll(paneTop).toBe(0);
  await page.mouse.wheel(0, clippedHeight);
  await finished.waitFor();
  await reading.waitFor({ state: "hidden" });
});

test("switching back after Back visits the phone's terminal instead of the saved desktop group", async ({
  signal,
}): Promise<void> => {
  const workbench = await startWorkbench();
  const { agent, page, workspaceId } = workbench;

  await openTerminal(workbench, signal);
  const session = await agent.sessions.create({ workspaceId, command: askTwice }, signal);
  const bell = page.locator(".reminder-bell .status-count");
  const hollow = (): Promise<string | null> => bell.getAttribute("data-hollow");

  await page.setViewportSize({ width: 412, height: 892 });
  await page.goto("files");
  await expect.poll(hollow).toBe("false");
  await page.locator(".reminder-bell").click();
  await expect.poll(hollow).toBe("true");
  await page.goBack();
  await page.waitForURL("**/files");

  await agent.sessions.send({
    workspaceId,
    sessionId: session.id,
    input: { type: "key", key: "Enter" },
  });

  await expect.poll(hollow).toBe("false");
  await page.getByRole("button", { name: en.shell.switchToTerminal }).click();
  await page.locator(".xterm-screen").getByText("Continue?").waitFor();
  await expect.poll(hollow).toBe("true");
});

test("a tap cannot activate a hidden branch action even after dragging off its button", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench();
  const git: GitCommand = await gitRepoFixture(directory);

  const readCurrentBranch = async (): Promise<string> =>
    (await git("branch", "--show-current")).stdout.trim();

  await git("commit", "--allow-empty", "-m", "Begin the book");
  await git("branch", "revisions");
  await page.goto("git");

  const branchTab: Locator = page.getByRole("button", { name: en.git.branches, exact: true });
  const branchName: Locator = page.getByRole("button", { name: "revisions", exact: true });
  const deleteButton: Locator = page.getByRole("button", { name: "Delete branch revisions" });
  const switchButton: Locator = page.getByRole("button", { name: "Switch to revisions" });
  const confirmations: string[] = [];

  page.on("dialog", (dialog: Dialog): void => {
    confirmations.push(dialog.message());
    void dialog.dismiss();
  });

  const touch: CDPSession = await page.context().newCDPSession(page);

  await branchTab.click();
  await branchName.waitFor();
  await tapButtonPosition(touch, switchButton);
  await branchName.hover();
  await deleteButton.hover();
  await page.mouse.down();
  await branchTab.hover();
  await page.mouse.up();
  await tapButtonPosition(touch, deleteButton);

  expect(confirmations).toEqual([]);
  expect(await readCurrentBranch()).toBe("main");

  await tapButtonPosition(touch, branchName);
  await tapButtonPosition(touch, deleteButton);
  await expect.poll((): string[] => confirmations).toEqual(["Delete branch revisions?"]);
  await tapButtonPosition(touch, switchButton);

  await expect.poll(readCurrentBranch).toBe("revisions");
});

for (const { viewport, requiresTap } of [
  { viewport: phoneViewport, requiresTap: true },
  { viewport: { width: 960, height: 820 }, requiresTap: false },
]) {
  const focusTiming: string = requiresTap ? "on tap" : "immediately";

  test(`terminal selection and reconnect at ${viewport.width}px focus input ${focusTiming}`, async ({
    signal,
  }: TestContext): Promise<void> => {
    const { page, agent, workspaceId, directory }: Workbench =
      await startWorkbench(tabletWithMouseOptions);

    const receiver: Session = await agent.sessions.create(
      {
        workspaceId,
        name: "Receiver",
        command: "stty raw -echo && printf 'Ready' && exec cat > received",
      },
      signal,
    );

    await page.setViewportSize(viewport);
    await page.goto(`terminal?session=${receiver.id}`);

    const touch: CDPSession = await page.context().newCDPSession(page);
    const picker: Locator = page.getByRole("button", { name: en.terminal.selectSession });
    const choice: Locator = page.getByRole("menuitem", { name: receiver.name, exact: true });
    const screen: Locator = page.locator(".xterm-screen").filter({ hasText: "Ready" });
    const editor: Locator = page.locator(".xterm textarea:not([readonly])");
    const focusedEditor: Locator = page.locator(".xterm textarea:focus");
    const received = (): Promise<string> => readFile(join(directory, "received"), "utf8");

    async function typeInTerminal(text: string): Promise<void> {
      await screen.waitFor();
      await editor.waitFor({ state: "attached" });
      if (requiresTap) {
        expect(await focusedEditor.count()).toBe(0);
        await tapButtonPosition(touch, screen);
      }

      await focusedEditor.waitFor({ state: "attached" });
      await page.keyboard.type(text);
    }

    await screen.waitFor();
    await tapButtonPosition(touch, picker);
    await choice.waitFor();
    await tapButtonPosition(touch, choice);
    await choice.waitFor({ state: "detached" });
    await typeInTerminal("first");
    await expect.poll(received).toBe("first");

    const previous: ElementHandle<Element> = await editor.elementHandle();

    assert.isDefined(agent.socket);
    agent.socket.terminate();
    await page.waitForFunction((element: Element): boolean => !element.isConnected, previous);
    await typeInTerminal("next");
    await expect.poll(received).toBe("firstnext");

    if (requiresTap) {
      const preedit: string = "ni hao";
      const candidate: Locator = page.getByText(preedit);
      const control: Locator = page.getByRole("button", { name: "CTRL", exact: true });

      // Dismissing the iOS keyboard can blur the textarea without a compositionend.
      await focusedEditor.evaluate((textarea: HTMLTextAreaElement, word: string): void => {
        textarea.dispatchEvent(new CompositionEvent("compositionstart"));
        textarea.dispatchEvent(new CompositionEvent("compositionupdate", { data: word }));
        textarea.value = word;

        textarea.dispatchEvent(
          new InputEvent("input", {
            inputType: "insertCompositionText",
            data: word,
            isComposing: true,
          }),
        );
      }, preedit);

      await candidate.waitFor();
      await focusedEditor.blur();
      expect(await candidate.isVisible()).toBe(false);
      expect(await focusedEditor.count()).toBe(0);
      await tapButtonPosition(touch, screen);
      await focusedEditor.waitFor({ state: "attached" });
      await tapButtonPosition(touch, control);
      await page.keyboard.press("a");
      await expect.poll(received).toBe("firstnext\x01");
      expect(await control.getAttribute("aria-pressed")).toBe("false");
    }
  });
}
