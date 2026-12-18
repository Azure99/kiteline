import { execFile, spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import {
  chmod,
  chown,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rmdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { CliInputError } from "@kiteline/shared/node/cli";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs, promisify } from "node:util";
import { lockAgentState } from "../state-lock.js";
import { atomicJson } from "@kiteline/shared/node/files";
import { resourceDirectory } from "@kiteline/shared/node/paths";
import {
  applicationPaths,
  installationPaths,
  lockInstallation,
  lockInstallationManagement,
  readInstallation,
  type Installation,
} from "./paths.js";
import { unixInstallationLayout } from "./layout.js";

const execute = promisify(execFile);

async function exists(path: string) {
  return lstat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        return false;
      }

      throw error;
    },
  );
}

function failures(message: string, errors: unknown[]) {
  return new AggregateError(errors, `${message}: ${errors.map(String).join("; ")}`);
}

async function cleanup(errors: unknown[], resource: string, action: () => Promise<unknown>) {
  try {
    await action();
  } catch (error) {
    errors.push(new Error(`Could not clean up ${resource}: ${String(error)}`, { cause: error }));
  }
}

async function command(file: string, args: string[], cwd?: string, input?: string) {
  const result = execute(file, args, { cwd, encoding: "utf8", maxBuffer: 128 * 1024 });

  result.child.stdin!.end(input);

  return (await result).stdout.trim();
}

async function hash(path: string) {
  const digest = createHash("sha256");

  for await (const chunk of createReadStream(path)) {
    digest.update(chunk);
  }

  return digest.digest("hex");
}

async function verifyPackage(directory: string) {
  const release = JSON.parse(await readFile(join(directory, "release.json"), "utf8"));

  if (
    release.kind !== "agent" ||
    release.platform !== (process.platform === "darwin" ? "macos" : "linux") ||
    release.architecture !== process.arch
  ) {
    throw new Error("A complete agent package matching this platform and architecture is required");
  }

  const checksum = process.platform === "darwin" ? "/usr/bin/shasum" : "sha256sum";
  const checksumArgs = process.platform === "darwin" ? ["-a", "256"] : [];

  await new Promise<void>((resolve, reject) => {
    const child = spawn(checksum, [...checksumArgs, "-c", "SHA256SUMS"], {
      cwd: directory,
      stdio: ["ignore", "ignore", "inherit"],
    });

    child.once("error", reject);

    child.once("close", (code, signal) => {
      if (code === 0) {
        resolve();

        return;
      }

      const reason = signal ? `terminated by ${signal}` : `exited with code ${code}`;

      reject(new Error(`Package checksum verification failed: ${checksum} ${reason}`));
    });
  });

  if ((await command(join(directory, "runtime/bin/node"), ["--version"])) !== `v${release.node}`) {
    throw new Error("Bundled Node does not match the installation manifest");
  }

  const identity = JSON.parse(await readFile(join(directory, "dist/native/identity.json"), "utf8"));

  if (
    (await command(join(directory, "dist/native/bin/tmux"), ["-V"])) !== `tmux ${identity.tmux}`
  ) {
    throw new Error("Bundled tmux does not match the native identity");
  }

  if ((await command(join(directory, "bin/kiteline-agent"), ["--version"])) !== release.version) {
    throw new Error("Agent does not match the installation manifest");
  }

  return release.version as string;
}

async function confirm(message: string, yes: boolean, signal: AbortSignal) {
  signal.throwIfAborted();
  console.log(message);
  if (yes) {
    return;
  }

  if (!process.stdin.isTTY) {
    throw new Error(
      "Interactive confirmation is required, or explicitly pass --yes for this invocation",
    );
  }

  const reader = createInterface({ input: process.stdin, output: process.stdout });

  reader.once("SIGINT", () => process.emit("SIGINT"));
  try {
    if ((await reader.question("Type yes to continue: ", { signal })).trim() !== "yes") {
      throw new Error("Cancelled");
    }
  } finally {
    reader.close();
  }
}

async function account(name: string): Promise<Installation> {
  if (process.platform === "darwin") {
    const plist = await command("/usr/bin/dscl", [
      "-plist",
      "/Search",
      "-read",
      `/Users/${name}`,
      "RecordName",
      "UniqueID",
      "PrimaryGroupID",
      "NFSHomeDirectory",
    ]);

    const record = JSON.parse(
      await command("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], undefined, plist),
    );

    const user = record["dsAttrTypeStandard:RecordName"]?.[0];
    const uid = Number(record["dsAttrTypeStandard:UniqueID"]?.[0]);
    const gid = Number(record["dsAttrTypeStandard:PrimaryGroupID"]?.[0]);
    const home = record["dsAttrTypeStandard:NFSHomeDirectory"]?.[0];

    if (
      typeof user !== "string" ||
      !Number.isInteger(uid) ||
      !Number.isInteger(gid) ||
      typeof home !== "string" ||
      !home.startsWith("/")
    ) {
      throw new Error("Specify an existing project user");
    }

    return { user, uid, gid, home };
  }

  const fields = (await command("getent", ["passwd", name])).split(":");

  const uid = Number(fields[2]);
  const gid = Number(fields[3]);
  const home = fields[5];

  if (
    !Number.isInteger(uid) ||
    !Number.isInteger(gid) ||
    !home?.startsWith("/") ||
    fields.length !== 7
  ) {
    throw new Error("Specify an existing project user");
  }

  return { user: fields[0]!, uid, gid, home };
}

async function acquireInstallationLocks(dataDir?: string) {
  const use = await lockInstallation();
  let state: (() => Promise<void>) | undefined;

  try {
    if (dataDir && (await exists(dataDir))) {
      state = await lockAgentState(dataDir);
    }
  } catch (error) {
    const errors = [error];

    await cleanup(errors, unixInstallationLayout.useFile, () => use.close());
    throw failures("Agent state is busy or unavailable; no running tasks were stopped", errors);
  }

  return {
    stateLocked: state !== undefined,
    async close() {
      const errors: unknown[] = [];

      if (state) {
        await cleanup(errors, "agent state lock", state);
      }

      await cleanup(errors, unixInstallationLayout.useFile, () => use.close());
      if (errors.length) {
        throw failures("Installation locks could not be closed", errors);
      }
    },
  };
}

async function assertInstallationIdle(dataDir?: string) {
  // This is a preflight check; each action reacquires its locks for the transaction.
  const locks = await acquireInstallationLocks(dataDir);

  await locks.close();
}

export async function writeLauncher(path: string, contents: string) {
  const temporary = `${path}.${randomUUID()}.pending`;

  try {
    await writeFile(temporary, contents, { flag: "wx", mode: 0o755 });
    await chmod(temporary, 0o755);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function replaceProgram(
  current: string,
  replacement: string,
  previous: string,
  publish: () => Promise<void>,
) {
  await rename(current, previous);
  try {
    await rename(replacement, current);
    await publish();
  } catch (error) {
    const errors = [error];

    await cleanup(errors, "replacement program", () =>
      rm(current, { recursive: true, force: true }),
    );

    await cleanup(errors, "previous program restore", () => rename(previous, current));
    throw failures(
      errors.length === 1
        ? "Upgrade failed; the previous program was restored. No instance was started"
        : `Upgrade and recovery failed; inspect ${current} and backup location ${previous}`,
      errors,
    );
  }
}

async function installProgram({
  user,
  enterCommitPhase,
}: {
  user: string;
  enterCommitPhase: () => void;
}) {
  const installation = await account(user);
  const previous = await readInstallation();

  if (previous) {
    if (previous.uid !== installation.uid) {
      throw new Error(`Current installation belongs to ${previous.user}`);
    }

    const source = JSON.parse(await readFile(join(resourceDirectory, "release.json"), "utf8"));

    const installed = JSON.parse(
      await readFile(join(unixInstallationLayout.directory, "release.json"), "utf8"),
    );

    if (source.version !== installed.version) {
      throw new Error(
        "A different version is installed; explicitly run kiteline-agent upgrade first",
      );
    }

    return "The same version is already installed; the program, identity and running tasks were not changed.";
  }

  for (const path of [unixInstallationLayout.directory, unixInstallationLayout.launcherFile]) {
    if (await exists(path)) {
      throw new Error(`${path} already exists; verify its purpose first`);
    }
  }

  await verifyPackage(resourceDirectory);
  enterCommitPhase();
  try {
    await writeFile(
      unixInstallationLayout.environmentFile,
      `# Application directories only; background environment belongs to your process manager.\nKITELINE_AGENT_HOME=${JSON.stringify(applicationPaths(installation.home).dataDir)}\n`,
      { flag: "wx", mode: 0o640 },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }

  await chown(unixInstallationLayout.environmentFile, 0, installation.gid);
  await chmod(unixInstallationLayout.environmentFile, 0o640);
  await installationPaths(installation);
  await writeFile(unixInstallationLayout.useFile, "", { flag: "a", mode: 0o640 });
  await chown(unixInstallationLayout.useFile, 0, installation.gid);
  await chmod(unixInstallationLayout.useFile, 0o640);
  const errors: unknown[] = [];

  try {
    if (process.platform === "darwin") {
      await command("/bin/cp", ["-a", "--", resourceDirectory, unixInstallationLayout.directory]);
    } else {
      await cp(resourceDirectory, unixInstallationLayout.directory, {
        recursive: true,
        verbatimSymlinks: true,
      });
    }

    await command("chown", ["-h", "-R", "-P", "0:0", unixInstallationLayout.directory]);

    await command("sh", [
      "-c",
      'umask 022; mkdir -p -- "$1"',
      "sh",
      dirname(unixInstallationLayout.launcherFile),
    ]);

    await atomicJson(unixInstallationLayout.recordFile, installation);
    await chmod(unixInstallationLayout.recordFile, 0o644);

    await writeLauncher(
      unixInstallationLayout.launcherFile,
      await readFile(
        join(unixInstallationLayout.directory, "bin/kiteline-agent-installed"),
        "utf8",
      ),
    );
  } catch (error) {
    errors.push(error);
    for (const path of [
      unixInstallationLayout.launcherFile,
      unixInstallationLayout.recordFile,
      unixInstallationLayout.directory,
    ]) {
      await cleanup(errors, path, () => rm(path, { recursive: true, force: true }));
    }
  }

  if (errors.length) {
    throw failures("Installation did not complete", errors);
  }

  return `Installed but not started. As ${installation.user}, run kiteline-agent bind --server <http-or-https-origin>, then kiteline-agent run.\nApplication directories: ${unixInstallationLayout.environmentFile}`;
}

async function upgrade({
  installation,
  archive,
  yes,
  enterCommitPhase,
  signal,
}: {
  installation: Installation;
  archive: string;
  yes: boolean;
  enterCommitPhase: () => void;
  signal: AbortSignal;
}) {
  await assertInstallationIdle();
  const source = resolve(archive);

  const temporary = await mkdtemp(
    join(dirname(unixInstallationLayout.directory), ".kiteline-upgrade-"),
  );

  const replacement = join(temporary, "new");
  const previous = join(temporary, "previous");

  const path = join(temporary, "input.tar.gz");
  let use: Awaited<ReturnType<typeof acquireInstallationLocks>> | undefined;
  let completion: string | undefined;
  const errors: unknown[] = [];

  try {
    const checksum = (await readFile(source + ".sha256", "utf8")).trim().split(/\s+/)[0];

    await cp(source, path);
    signal.throwIfAborted();
    if (
      !checksum ||
      !/^[a-f0-9]{64}$/i.test(checksum) ||
      (await hash(path)) !== checksum.toLowerCase()
    ) {
      throw new Error("Package SHA256 verification failed");
    }

    await mkdir(replacement, { mode: 0o755 });
    await chmod(replacement, 0o755);

    await command("tar", [
      "-xpzf",
      path,
      "--strip-components=1",
      "--no-same-owner",
      "-C",
      replacement,
    ]);

    signal.throwIfAborted();
    const version = await verifyPackage(replacement);
    const newLauncher = await readFile(join(replacement, "bin/kiteline-agent-installed"), "utf8");

    await confirm(
      `Install version ${version}, retaining binding, configuration, workspaces and task data? No instance will be started. Coordinate external restart policies before continuing.`,
      yes,
      signal,
    );

    enterCommitPhase();
    use = await acquireInstallationLocks();
    await command("chown", ["-h", "-R", "-P", "0:0", replacement]);

    await replaceProgram(unixInstallationLayout.directory, replacement, previous, () =>
      writeLauncher(unixInstallationLayout.launcherFile, newLauncher),
    );

    completion = `Upgraded to ${version}; not started. Run kiteline-agent run as ${installation.user}, or start it using your external manager.`;
    await rm(previous, { recursive: true });
  } catch (error) {
    errors.push(error);
  } finally {
    await cleanup(errors, temporary, async () => {
      if (await exists(previous)) {
        console.error(
          completion
            ? `Upgrade is applied; backup cleanup is incomplete at ${previous}`
            : `Previous program backup retained at ${previous}`,
        );
      } else {
        await rm(temporary, { recursive: true, force: true });
      }
    });

    if (use) {
      await cleanup(errors, unixInstallationLayout.useFile, () => use!.close());
    }
  }

  if (errors.length) {
    throw failures(
      completion ? `${completion} Cleanup failed` : "Upgrade did not complete",
      errors,
    );
  }

  return completion;
}

async function uninstall({
  installation,
  purge,
  yes,
  enterCommitPhase,
  signal,
}: {
  installation: Installation;
  purge: boolean;
  yes: boolean;
  enterCommitPhase: () => void;
  signal: AbortSignal;
}) {
  let { dataDir, runDir } = await installationPaths(installation);
  let externalRun = false;

  if (purge) {
    // Resolve once: locking, confirmation, containment checks and deletion share these paths.
    const actual = new Map<string, string>();

    for (const path of new Set([dataDir, runDir])) {
      const info = await lstat(path).catch((error) => {
        if (error.code !== "ENOENT") {
          throw error;
        }
      });

      if (info && !info.isDirectory()) {
        throw new Error("Purge requires a real dedicated directory: " + path);
      }

      actual.set(path, info ? await realpath(path) : path);
    }

    const isWithin = (parent: string, child: string) =>
      child !== parent && child.startsWith(parent.endsWith("/") ? parent : parent + "/");

    dataDir = actual.get(dataDir)!;
    runDir = actual.get(runDir)!;
    if (isWithin(runDir, dataDir)) {
      throw new Error("Purge run directory must not contain the data directory");
    }

    externalRun = runDir !== dataDir && !isWithin(dataDir, runDir);
  }

  await assertInstallationIdle(purge ? dataDir : undefined);

  await confirm(
    `Remove the agent program? ${purge ? `Delete all contents of dedicated data ${dataDir} and run ${runDir}, including tasks and additional files.` : `Retain state and tasks at ${dataDir}.`} Project/work files outside the listed directories and external manager configuration are retained.`,
    yes,
    signal,
  );

  enterCommitPhase();
  const use = await acquireInstallationLocks(purge ? dataDir : undefined);

  const errors: unknown[] = [];

  try {
    if (purge && externalRun) {
      await rm(runDir, { recursive: true, force: true });
    }

    if (purge && use.stateLocked) {
      // Keep the proper-lockfile directory until its release callback runs.
      for (const entry of await readdir(dataDir)) {
        if (entry !== "process.lock") {
          await rm(join(dataDir, entry), { recursive: true, force: true });
        }
      }
    }

    if (purge) {
      await rm(unixInstallationLayout.environmentFile, { force: true });
    }

    await rm(unixInstallationLayout.launcherFile, { force: true });
    await rm(unixInstallationLayout.directory, { recursive: true, force: true });
    await rm(unixInstallationLayout.recordFile, { force: true });
    if (purge) {
      await rm(unixInstallationLayout.useFile);
    }
  } catch (error) {
    errors.push(error);

    console.error(
      `Uninstall is incomplete. Inspect ${unixInstallationLayout.directory}, ${unixInstallationLayout.launcherFile}, ${unixInstallationLayout.recordFile} and ${dataDir}.`,
    );
  } finally {
    await cleanup(errors, unixInstallationLayout.useFile, () => use.close());
  }

  if (!errors.length && purge) {
    // The state lock is released by now; rmdir only, so data written since then is not deleted.
    if (use.stateLocked) {
      await cleanup(errors, dataDir, () => rmdir(dataDir));
    }

    // No product mutation may follow the removal of this management-lock pathname.
    if (!errors.length) {
      await cleanup(errors, unixInstallationLayout.managementFile, () =>
        rm(unixInstallationLayout.managementFile),
      );
    }
  }

  if (errors.length) {
    throw failures("Uninstall did not complete", errors);
  }

  if (purge) {
    return "Uninstalled; dedicated data, env and installation locks removed.";
  }

  return `Uninstalled; state retained. External manager configuration was not changed. Application directory configuration was not removed: ${unixInstallationLayout.environmentFile}. Stable installation lock files were not removed: ${unixInstallationLayout.useFile}, ${unixInstallationLayout.managementFile}.`;
}

function parseMaintenanceArguments(
  action: string,
  args: string[],
):
  | { action: "install"; user: string }
  | { action: "upgrade"; archive: string; yes: boolean }
  | { action: "uninstall"; purge: boolean; yes: boolean } {
  if (action === "install") {
    const { values } = parseArgs({ args, options: { user: { type: "string" } } });

    if (!values.user) {
      throw new CliInputError(
        "invalid_argument",
        "Usage: kiteline-agent install --user PROJECT_USER",
      );
    }

    return { action: "install" as const, user: values.user };
  }

  if (action === "upgrade") {
    const { values } = parseArgs({
      args,
      options: { archive: { type: "string" }, yes: { type: "boolean" } },
    });

    if (!values.archive) {
      throw new CliInputError(
        "invalid_argument",
        "Usage: kiteline-agent upgrade --archive RELEASE.tar.gz [--yes]",
      );
    }

    return { action: "upgrade" as const, archive: values.archive, yes: !!values.yes };
  }

  const { values } = parseArgs({
    args,
    options: { purge: { type: "boolean" }, yes: { type: "boolean" } },
  });

  return { action: "uninstall" as const, purge: !!values.purge, yes: !!values.yes };
}

export async function installCli(action: string, args: string[]) {
  if (process.platform === "win32") {
    throw new Error("Use the public kiteline-agent.ps1 launcher for Windows installation changes");
  }

  const options = parseMaintenanceArguments(action, args);

  if (process.getuid?.() !== 0) {
    throw new Error("Installation changes require sudo or root; run the agent as the project user");
  }

  if (resourceDirectory === unixInstallationLayout.directory) {
    throw new Error("Use the public kiteline-agent launcher for installation changes");
  }

  await command("sh", [
    "-c",
    'umask 022; mkdir -p -- "$1"',
    "sh",
    dirname(unixInstallationLayout.directory),
  ]);

  const management = await lockInstallationManagement();
  const errors: unknown[] = [];
  let completion: string | undefined;
  let commitPhase = false;
  const cancellation = new AbortController();

  const handlers = Object.entries({ SIGHUP: 129, SIGINT: 130, SIGTERM: 143 }).map(
    ([signal, code]) => ({
      signal: signal as NodeJS.Signals,
      handler: () => {
        process.exitCode = code;
        if (!commitPhase) {
          cancellation.abort(new Error(`${signal}: cancelled`));
        }

        console.error(
          commitPhase
            ? `${signal} received; finishing installation changes and cleanup before exit.`
            : `${signal} received; cancelling preparation and cleaning up before exit.`,
        );
      },
    }),
  );

  const enterCommitPhase = () => {
    cancellation.signal.throwIfAborted();
    commitPhase = true;
  };

  for (const { signal, handler } of handlers) {
    process.on(signal, handler);
  }

  try {
    if (options.action === "install") {
      completion = await installProgram({ user: options.user, enterCommitPhase });
    } else {
      const installation = await readInstallation();

      if (!installation) {
        throw new Error("kiteline-agent is not installed");
      }

      if (options.action === "upgrade") {
        completion = await upgrade({
          installation,
          archive: options.archive,
          yes: options.yes,
          enterCommitPhase,
          signal: cancellation.signal,
        });
      } else {
        completion = await uninstall({
          installation,
          purge: options.purge,
          yes: options.yes,
          enterCommitPhase,
          signal: cancellation.signal,
        });
      }
    }
  } catch (error) {
    errors.push(error);
  } finally {
    await cleanup(errors, unixInstallationLayout.managementFile, () => management.close());
    for (const { signal, handler } of handlers) {
      process.off(signal, handler);
    }
  }

  if (errors.length) {
    throw failures(
      completion ? `${completion} Cleanup failed` : "Installation management failed",
      errors,
    );
  }

  cancellation.signal.throwIfAborted();
  if (completion) {
    console.log(completion);
  }
}
