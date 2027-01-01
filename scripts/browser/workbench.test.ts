import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  chromium,
  type Browser,
  type CDPSession,
  type Dialog,
  type Locator,
  type Page,
  type Request,
  type ViewportSize,
} from "playwright-core";
import { assert, expect, onTestFinished, test, vi, type TestContext } from "vitest";
import { Agent } from "../../packages/agent/src/agent.js";
import { testConfig } from "../../packages/agent/test/support/config.js";
import { gitRepoFixture, isolateGitEnvironment } from "../../packages/agent/test/support/git.js";
import { serverFixture } from "../../packages/server/test/fixture.js";
import {
  isGitWriteMethod,
  type GitWriteMethod,
  type Session,
  type Workspace,
} from "../../packages/shared/src/protocol/index.js";
import { en } from "../../packages/web/src/i18n/en.js";

type GitCommand = Awaited<ReturnType<typeof gitRepoFixture>>;

const phoneViewport: ViewportSize = { width: 390, height: 844 };

interface Workbench {
  agent: Agent;
  directory: string;
  page: Page;
  workspaceId: string;
}

async function startWorkbench(browserArgs: string[] = []): Promise<Workbench> {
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
    ...(executablePath ? { executablePath } : { channel: "chrome" }),
    args: browserArgs,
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

  return { agent, directory, page, workspaceId: workspace.id };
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

test("moving to the next file does not redraw the commit rows in history", async (): Promise<void> => {
  const { page, directory } = await startWorkbench();
  const git = await gitRepoFixture(directory);

  await git("commit", "--allow-empty", "-m", "Begin the book");
  await writeFile(join(directory, "first.txt"), "First chapter\n");
  await writeFile(join(directory, "second.txt"), "Second chapter\n");
  await git("add", ".");
  await git("commit", "-m", "Add two chapters");
  await page.goto("git");
  await page.getByRole("button", { name: /^Add two chapters/ }).click();
  await page.locator(".diff-line").filter({ hasText: "Second chapter" }).waitFor();

  const reading = page.locator('button[aria-current="true"]');

  await reading.filter({ hasText: "first.txt" }).waitFor();
  const redrawnRows = await page.evaluateHandle(observeRows, ".list-row:has(time)");

  await page.getByRole("button", { name: en.git.nextFile }).click();
  await reading.filter({ hasText: "second.txt" }).waitFor();
  const redrawn = await redrawnRows.evaluate((count) => count());

  expect(redrawn, "commit rows redrawn while reading").toBe(0);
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

interface TouchPoint {
  x: number;
  y: number;
}

async function readButtonCenter(button: Locator): Promise<TouchPoint> {
  const box: Awaited<ReturnType<Locator["boundingBox"]>> = await button.boundingBox();

  assert.isNotNull(box);

  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

// Inject touch without changing the laptop's hover capability.
async function tapButtonPosition(touch: CDPSession, button: Locator): Promise<void> {
  const center: TouchPoint = await readButtonCenter(button);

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

  const center: TouchPoint = await readButtonCenter(dot);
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

const tabletWithMouseArgs: string[] = [`--blink-settings=${tabletWithMouseSettings}`];

test("a tablet with a mouse keeps the commit draft when switching Git layouts", async (): Promise<void> => {
  const { page, directory }: Workbench = await startWorkbench(tabletWithMouseArgs);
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
  await page.setViewportSize({ width: desktopWidth, height: tabletHeight });
  await page.getByRole("button", { name: /^Begin the book/ }).waitFor();
  expect(await message.inputValue()).toBe(draft);
});

test("touch Git sync requires a separate click and respects pull cancellation", async ({
  signal,
}: TestContext): Promise<void> => {
  const { agent, workspaceId, page, directory }: Workbench =
    await startWorkbench(tabletWithMouseArgs);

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
