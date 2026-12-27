import { afterEach, expect, test, vi } from "vitest";
import { createInstance } from "i18next";
import { resources } from "../src/i18n";
import { GitActions } from "../src/git/actions";
import { TabDrafts } from "../src/workspace/tab-drafts";
import { switchBranch } from "../src/git/branch-switch";
import { serveRpc, succeed, type RpcRequest } from "./support/rpc-http";

afterEach(() => vi.unstubAllGlobals());

test("cancelling a branch switch sends no request; confirming sends one", async () => {
  const requests: RpcRequest[] = [];
  const translation = createInstance();

  await translation.init({ resources, lng: "en", interpolation: { escapeValue: false } });
  const confirmation = "A program is running in Shell 9.\n\nSwitch to feature anyway?";
  const confirm = vi.fn(() => false);
  const browserWindow = Object.assign(new EventTarget(), { confirm });

  vi.stubGlobal("window", browserWindow);

  await serveRpc(
    (request, response) => {
      requests.push(request);
      succeed(response, request, {});
    },
    async () => {
      const options = {
        actions: new GitActions(new TabDrafts()),
        target: {
          deviceId: "device",
          workspaceId: "workspace",
          repoId: "repository",
          commonDir: "/repository/.git",
        },
        branch: { name: "feature", oid: "a".repeat(40) },
        t: translation.t,
        programWarning: "A program is running in Shell 9.",
      };

      await switchBranch(options);
      expect(confirm).toHaveBeenCalledExactlyOnceWith(confirmation);
      expect(requests).toEqual([]);
      confirm.mockReturnValue(true);
      const completion = await switchBranch(options);

      expect(completion?.outcome).toBe("succeeded");
      expect(confirm).toHaveBeenCalledTimes(2);

      expect(requests).toMatchObject([
        {
          method: "git.branch.switch",
          params: {
            workspaceId: "workspace",
            repoId: "repository",
            name: "feature",
            refOid: options.branch.oid,
          },
        },
      ]);

      confirm.mockClear();
      const withoutWarning = await switchBranch({ ...options, programWarning: undefined });

      expect(withoutWarning?.outcome).toBe("succeeded");
      expect(confirm).not.toHaveBeenCalled();
      expect(requests).toHaveLength(2);
    },
  );
});
