import { afterEach, expect, test, vi } from "vitest";
import type { Commit, GitHistory } from "@kiteline/shared/protocol";
import { HistoryPages, type HistoryPage } from "../src/git/history-pages";
import { ReadController } from "../src/lib/read-controller";
import { serveRpc, succeed, type RpcRequest } from "./support/rpc-http";

afterEach(() => vi.unstubAllGlobals());

const olderCommitOid = "b".repeat(40);

const initialCommit: Commit = {
  oid: "a".repeat(40),
  parents: [olderCommitOid],
  author: "Developer",
  time: "2026-12-16T00:00:00Z",
  subject: "Latest change",
};

const olderCommit: Commit = {
  ...initialCommit,
  oid: olderCommitOid,
  parents: [],
  subject: "Initial commit",
};

test("a failed next page keeps the old page and retries the same anchor and offset", async () => {
  const requests: RpcRequest[] = [];
  let rejectNextPage = true;

  const firstPage: GitHistory = {
    commits: [initialCommit],
    anchorOid: initialCommit.oid,
    nextOffset: 1,
  };

  await serveRpc(
    (request, response) => {
      requests.push(request);
      if (!request.params.offset) {
        succeed(response, request, firstPage);
      } else if (rejectNextPage) {
        rejectNextPage = false;
        response.setHeader("content-type", "application/json");

        response.end(
          JSON.stringify({
            id: request.id,
            outcome: "failed",
            error: { code: "busy", message: "History is busy" },
          }),
        );
      } else {
        succeed(response, request, { commits: [olderCommit], anchorOid: initialCommit.oid });
      }
    },
    async () => {
      const pages = new HistoryPages("device", "workspace", "repository");
      const controller = new ReadController({ visible: () => true, subscribe: () => () => {} });
      let shown: HistoryPage | undefined;

      const handle = controller.register({
        enabled: true,
        read: (io) => pages.read(io),
        receive(page) {
          pages.receive(page);
          shown = page;
        },
      });

      try {
        await handle.idle();
        expect(shown?.value).toEqual(firstPage);
        pages.next();
        await handle.refresh();
        expect(handle.snapshot().error).toMatchObject({ code: "busy" });
        expect(shown?.value).toEqual(firstPage);
        await handle.refresh();
        expect(shown?.value.commits).toEqual([olderCommit]);

        expect(requests.map((request) => request.params)).toEqual([
          { workspaceId: "workspace", repoId: "repository", offset: 0 },
          {
            workspaceId: "workspace",
            repoId: "repository",
            anchorOid: initialCommit.oid,
            offset: 1,
          },
          {
            workspaceId: "workspace",
            repoId: "repository",
            anchorOid: initialCommit.oid,
            offset: 1,
          },
        ]);

        pages.previous();
        await handle.refresh();
        expect(shown?.value).toEqual(firstPage);

        expect(requests.at(-1)?.params).toEqual({
          workspaceId: "workspace",
          repoId: "repository",
          offset: 0,
        });
      } finally {
        handle.detach();
      }
    },
  );
});
