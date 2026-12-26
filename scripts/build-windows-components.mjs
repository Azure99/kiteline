import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareWindowsNotices } from "./prepare-windows-notices.mjs";
import { windowsRuntimeFiles } from "./windows-components.ts";
import {
  capture,
  copy,
  digest,
  files,
  hash,
  json,
  nodeHeadersInput,
  nodeInput,
  prepareInputs,
  ripgrepInput,
  ripgrepLicenseFiles,
  run,
  tmuxSourceFiles,
  writeTerminalWidths,
  verifyComponentFiles,
  verifyPreparedInputs,
  writeJson,
} from "./release-inputs.mjs";

const root = resolve(import.meta.dirname, "..");
const release = json(join(root, "release/inputs.json"));
const recipe = json(join(root, "release/agent-windows.json"));
const { tmux } = release;
const node = nodeInput(release.node, "windows-amd64");
const ripgrep = ripgrepInput(release.ripgrep, "windows-amd64");
const msysRuntime = recipe.packages.find((pkg) => pkg.name === "msys2-runtime");

const inputSourceFiles = [
  "release/inputs.json",
  "release/agent-windows.json",
  "release/ubuntu.sources",
  "release/Dockerfile.windows-native",
  "scripts/build-windows-components.mjs",
  "scripts/release-inputs.mjs",
  "scripts/build-windows-msys.sh",
  "scripts/build-windows-runtime.sh",
  "scripts/build-windows-addon.sh",
  "scripts/prepare-windows-notices.mjs",
  "scripts/windows-components.ts",
  ...tmuxSourceFiles(root),
  "native/tmux/cygwin-outfd.patch",
  "native/msys/ctrl-c.patch",
  "native/msys/conpty.patch",
  "native/tmux/tmux.terminfo",
  "native/terminal/pty-bridge.c",
  // This scan records input identity; build-windows-addon.sh lists the compilation units.
  ...readdirSync(join(root, "native/windows"))
    .filter((file) => /\.(cc|hpp|def)$/.test(file))
    .sort()
    .map((file) => `native/windows/${file}`),
];

const downloads = {
  "node.zip": node.download,
  "node-headers.tar.gz": nodeHeadersInput(release.node),
  "rg.zip": ripgrep.download,
  "msys2-base.tar.xz": recipe.bootstrap,
  "tmux.tar.gz": tmux,
  "conpty.nupkg": recipe.conpty.archive,
  ...Object.fromEntries(
    Object.entries(recipe.conpty.licenses).map(([name, input]) => [`conpty/${name}`, input]),
  ),
  ...Object.fromEntries(recipe.packages.map((pkg) => [`packages/${pkg.name}.tar.zst`, pkg])),
  ...Object.fromEntries(
    Object.entries(recipe.sources).map(([name, input]) => [`sources/${name}`, input]),
  ),
};

export function windowsInputs() {
  return {
    downloads,
    files: Object.fromEntries(inputSourceFiles.map((file) => [file, digest(join(root, file))])),
  };
}

function verifyInputs(directory) {
  return verifyPreparedInputs(directory, windowsInputs(), "Windows");
}

function prepareWindowsInputs(directory) {
  prepareInputs(directory, root, inputSourceFiles, windowsInputs());
}

function buildWindowsMsys(directory, destination) {
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error("MSYS components require a Windows x64 build host");
  }

  const expected = verifyInputs(directory);

  // A fresh private root avoids installed packages, shell profiles and rolling updates.
  mkdirSync(destination);
  const temporary = mkdtempSync(join(destination, "build-"));

  try {
    const tar = join(process.env.SystemRoot, "System32/tar.exe");
    const sevenZip = join(process.env.ProgramFiles, "7-Zip/7z.exe");
    const bootstrap = join(temporary, "bootstrap");

    run(sevenZip, ["x", "-y", `-o${bootstrap}`, join(directory, "msys2-base.tar.xz")]);
    run(tar, ["-xf", join(bootstrap, "msys2-base.tar"), "-C", temporary]);
    const msys = join(temporary, "msys64");

    for (const pkg of recipe.packages) {
      run(sevenZip, [
        "x",
        "-tzstd",
        "-y",
        `-o${bootstrap}`,
        join(directory, "packages", `${pkg.name}.tar.zst`),
      ]);

      const archive = join(bootstrap, `${pkg.name}.tar`);

      run(tar, ["-xf", archive, "-C", msys]);
      rmSync(archive);
    }

    const runtimeSource = `msys2-runtime-${msysRuntime.version}.src.tar`;

    run(sevenZip, [
      "x",
      "-tzstd",
      "-y",
      `-o${bootstrap}`,
      join(directory, "sources", `${runtimeSource}.zst`),
    ]);

    run(tar, ["-xf", join(bootstrap, runtimeSource), "-C", temporary]);
    const runtimeRecipe = join(temporary, "msys2-runtime");
    const runtimeArchive = join(temporary, "runtime.tar");

    run("git", [
      `--git-dir=${join(runtimeRecipe, "msys2-runtime")}`,
      "archive",
      "--format=tar",
      `--output=${runtimeArchive}`,
      `cygwin-${msysRuntime.version.split("-")[0]}`,
    ]);

    mkdirSync(join(temporary, "runtime-source"));
    run(tar, ["-xf", runtimeArchive, "-C", join(temporary, "runtime-source")]);

    const environment = {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.SystemRoot,
      PATH: `${join(msys, "usr/bin")};${join(process.env.SystemRoot, "System32")}`,
      HOME: "/tmp",
      TMP: join(msys, "tmp"),
      TEMP: join(msys, "tmp"),
      MSYSTEM: "MSYS",
      MSYS2_ARG_CONV_EXCL: "*",
      MSYS2_ENV_CONV_EXCL: "*",
    };

    writeTerminalWidths(directory, join(temporary, "source"));

    run(
      join(msys, "usr/bin/bash.exe"),
      [
        "--noprofile",
        "--norc",
        join(directory, "scripts/build-windows-msys.sh").replaceAll("\\", "/"),
        directory,
        destination,
        runtimeRecipe,
        temporary,
      ],
      { env: environment, cwd: temporary },
    );
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }

  writeJson(join(destination, "build.json"), {
    inputs: hash(expected),
    files: files(destination),
  });
}

function buildWindowsAddon(directory, destination) {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("The fixed Windows addon builder requires Linux x64 and Docker");
  }

  const expected = verifyInputs(directory);

  mkdirSync(destination);
  const image = "kiteline-windows-native-builder";

  run("docker", [
    "build",
    "--platform",
    "linux/amd64",
    "--build-arg",
    `UBUNTU=${release.ubuntu}`,
    "--build-arg",
    `CA_CERTIFICATES_URL=${release.caCertificates.url}`,
    "--build-arg",
    `CA_CERTIFICATES_SHA256=${release.caCertificates.sha256}`,
    "--build-arg",
    "HTTP_PROXY",
    "--build-arg",
    "HTTPS_PROXY",
    "--build-arg",
    "NO_PROXY",
    "-t",
    image,
    "-f",
    join(directory, "release/Dockerfile.windows-native"),
    join(directory, "release"),
  ]);

  const imageId = capture("docker", ["image", "inspect", "--format", "{{.Id}}", image]);

  run("docker", [
    "run",
    "--rm",
    "--network",
    "none",
    "--platform",
    "linux/amd64",
    "-v",
    `${directory}:/inputs:ro`,
    "-v",
    `${destination}:/output`,
    imageId,
    "bash",
    "/inputs/scripts/build-windows-addon.sh",
  ]);

  writeJson(join(destination, "build.json"), {
    inputs: hash(expected),
    image: imageId,
    files: files(destination),
  });
}

function verifiedBuild(directory, expected) {
  const build = json(join(directory, "build.json"));
  const actual = files(directory);

  delete actual["build.json"];
  if (build.inputs !== hash(expected) || hash(build.files) !== hash(actual)) {
    throw new Error(`Windows component build is stale or damaged: ${directory}`);
  }

  return build;
}

export function verifyWindowsComponents(directory) {
  const identity = json(join(directory, "native/identity.json"));

  if (hash(identity.inputs) !== hash(windowsInputs())) {
    throw new Error("Windows components do not match this source; rebuild them");
  }

  verifyComponentFiles(directory, identity, windowsRuntimeFiles, "Windows");

  return identity;
}

function assembleWindowsComponents(directory, msysDirectory, addonDirectory, destination) {
  const expected = verifyInputs(directory);

  verifiedBuild(msysDirectory, expected);
  verifiedBuild(addonDirectory, expected);
  mkdirSync(destination);
  const temporary = mkdtempSync("/var/tmp/kiteline-windows-assemble-");
  const native = join(destination, "native");

  try {
    run("unzip", [
      "-q",
      join(directory, "node.zip"),
      `${node.archiveRoot}/node.exe`,
      `${node.archiveRoot}/LICENSE`,
      "-d",
      temporary,
    ]);

    copy(join(temporary, node.archiveRoot, "node.exe"), join(destination, "runtime/bin/node.exe"));
    copy(join(temporary, node.archiveRoot, "LICENSE"), join(destination, "runtime/LICENSE"));
    run("unzip", ["-q", join(directory, "rg.zip"), "-d", temporary]);
    const rg = join(temporary, ripgrep.archiveRoot);

    copy(join(rg, "rg.exe"), join(native, "bin/rg.exe"));
    for (const file of ripgrepLicenseFiles) {
      copy(join(rg, file), join(native, "licenses/ripgrep", file));
    }

    const conpty = join(temporary, "conpty");

    run("unzip", [
      "-q",
      join(directory, "conpty.nupkg"),
      "runtimes/win-x64/native/conpty.dll",
      "build/native/runtimes/x64/OpenConsole.exe",
      "-d",
      conpty,
    ]);

    copy(
      join(conpty, "runtimes/win-x64/native/conpty.dll"),
      join(native, "msys/usr/bin/conpty.dll"),
    );

    copy(
      join(conpty, "build/native/runtimes/x64/OpenConsole.exe"),
      join(native, "msys/usr/bin/OpenConsole.exe"),
    );

    for (const [pkg, paths] of Object.entries(recipe.runtimeFiles)) {
      const extracted = join(temporary, pkg);

      mkdirSync(extracted);
      run("tar", ["-xf", join(directory, "packages", `${pkg}.tar.zst`), "-C", extracted, ...paths]);
      for (const file of paths) {
        copy(join(extracted, file), join(native, "msys", file));
      }
    }

    copy(join(msysDirectory, "tmux.exe"), join(native, "msys/usr/bin/tmux.exe"));
    copy(join(msysDirectory, "pty-bridge.exe"), join(native, "msys/usr/bin/pty-bridge.exe"));
    copy(join(msysDirectory, "msys-2.0.dll"), join(native, "msys/usr/bin/msys-2.0.dll"));

    copy(
      join(msysDirectory, "terminfo/74/tmux-256color"),
      join(native, "msys/usr/share/terminfo/74/tmux-256color"),
    );

    copy(join(msysDirectory, "tmux-LICENSE"), join(native, "licenses/tmux.txt"));
    for (const directory of ["etc", "tmp"]) {
      mkdirSync(join(native, "msys", directory));
    }

    copy(join(addonDirectory, "kiteline-windows.node"), join(native, "kiteline-windows.node"));

    copy(
      join(addonDirectory, "kiteline-agent.exe"),
      join(destination, "command/kiteline-agent.exe"),
    );

    cpSync(join(addonDirectory, "licenses"), join(native, "licenses"), { recursive: true });
    prepareWindowsNotices(directory, native);

    const componentFiles = files(destination);

    for (const file of windowsRuntimeFiles) {
      if (!componentFiles[file]) {
        throw new Error(`Missing Windows component: ${file}`);
      }
    }

    const binaries = new Set(
      Object.keys(componentFiles).map((name) => basename(name).toLowerCase()),
    );

    const systemDll =
      /^(?:api-ms-win-[a-z0-9-]+|ext-ms-win-uiacore-l1-1-[01]|advapi32|bcryptprimitives|crypt32|d2d1|d3d11|d3dcompiler_47|dbghelp|dwrite|dxgi|gdi32|imm32|iphlpapi|kernel32|msvcrt|ntdll|ole32|oleaut32|propsys|shell32|user32|userenv|usp10|winmm|ws2_32)\.dll$/i;

    for (const file of Object.keys(componentFiles).filter((file) =>
      /\.(exe|dll|node)$/.test(file),
    )) {
      const pe = run("objdump", ["-p", join(destination, file)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
        maxBuffer: 64 * 1024 * 1024,
      });

      for (const match of pe.matchAll(/DLL Name:\s*(\S+)/g)) {
        if (!systemDll.test(match[1]) && !binaries.has(match[1].toLowerCase())) {
          throw new Error(`Unbundled Windows dependency: ${file} -> ${match[1]}`);
        }
      }
    }

    writeJson(join(native, "identity.json"), {
      linkage: "windows-msys",
      architecture: "x64",
      node: `v${release.node.version}`,
      tmux: tmux.version,
      ripgrep: { version: release.ripgrep.version },
      inputs: expected,
      files: componentFiles,
    });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...positionals] = process.argv.slice(2);
  const [first, second, third, fourth, extra] = positionals;

  if (
    !first ||
    extra ||
    (mode === "prepare" ? second : !second) ||
    (mode === "assemble" ? !third || !fourth : third)
  ) {
    throw new Error(
      "Usage: node scripts/build-windows-components.mjs prepare INPUTS | tmux|addon INPUTS OUTPUT | assemble INPUTS TMUX ADDON OUTPUT",
    );
  }

  if (mode === "prepare") {
    const [inputsDirectory] = positionals;

    prepareWindowsInputs(resolve(inputsDirectory));
  } else if (mode === "tmux") {
    const [inputsDirectory, msysDirectory] = positionals;

    buildWindowsMsys(resolve(inputsDirectory), resolve(msysDirectory));
  } else if (mode === "addon") {
    const [inputsDirectory, addonDirectory] = positionals;

    buildWindowsAddon(resolve(inputsDirectory), resolve(addonDirectory));
  } else if (mode === "assemble") {
    const [inputsDirectory, msysDirectory, addonDirectory, componentsDirectory] = positionals;

    assembleWindowsComponents(
      resolve(inputsDirectory),
      resolve(msysDirectory),
      resolve(addonDirectory),
      resolve(componentsDirectory),
    );
  } else {
    throw new Error(`Unknown Windows component build: ${mode}`);
  }
}
