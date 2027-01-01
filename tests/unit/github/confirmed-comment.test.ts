import { describe, expect, it, vi } from "vitest";
import type { GitHubClient } from "../../../src/github/client.js";
import type { WriteContext } from "../../../src/github/write-context.js";
import type { ToolDeps } from "../../../src/mcp/tool-deps.js";
import { postReviewVerdictTool } from "../../../src/mcp/tools/post-review-verdict.js";
import { postSummaryTool } from "../../../src/mcp/tools/post-summary.js";
import { createReviewStatusStore } from "../../../src/queue/review-status.js";

const APP_ID = 42;
const headSha = "3facb641b17b1f31e9fb1895b558548cd48dcb78";
const pr = { owner: "o", repo: "r", prNumber: 7 };

interface StoredComment {
  id: number;
  body: string;
  created_at: string;
  user: { login: string };
  performed_via_github_app: { id: number } | null;
}

const httpError = (status?: number) => Object.assign(new Error("boom"), { status });

// PR のコメント一覧を持つ GitHub の代役。created=true なら、コメントを作ってから失敗を返す。
function setup(options: {
  failure?: Error;
  created?: boolean;
  appId?: number | null;
  readbackError?: Error;
}) {
  const comments: StoredComment[] = [];
  let failure: Error | undefined;
  const createComment = vi.fn(async ({ body }: { body: string }) => {
    const id = 100 + comments.length;
    const appId = options.appId === undefined ? APP_ID : options.appId;
    if (failure === undefined || options.created) {
      comments.push({
        id,
        body,
        created_at: "2027-01-01T00:00:00Z",
        user: { login: "thread-owl[bot]" },
        performed_via_github_app: appId === null ? null : { id: appId },
      });
    }
    if (failure !== undefined) throw failure;
    return { data: { id } };
  });
  const listComments = vi.fn();
  const paginate = vi.fn(async (method: unknown) => {
    if (method !== listComments) return [];
    if (options.readbackError) throw options.readbackError;
    return comments;
  });
  const client = {
    rest: {
      issues: { createComment, listComments },
      pulls: {
        get: vi.fn().mockResolvedValue({
          data: {
            number: 7,
            title: "t",
            body: null,
            state: "open",
            head: { sha: headSha, ref: "feat" },
            base: { sha: "base", ref: "main" },
            html_url: "u",
          },
        }),
      },
      repos: {
        getBranch: vi.fn().mockResolvedValue({
          data: { protection: { enabled: false, required_status_checks: null } },
        }),
        getBranchRules: vi.fn(),
        listCommitStatusesForRef: vi.fn(),
      },
      checks: { listForRef: vi.fn() },
      paginate,
    },
  } as unknown as GitHubClient;
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const ctx: WriteContext = { appId: String(APP_ID), client, allowedRepos: ["o/r"], logger };
  const reviewStatus = createReviewStatusStore();
  reviewStatus.markPending(pr, headSha);
  const deps = { getWriteContext: async () => ctx, reviewStatus } as unknown as ToolDeps & {
    reviewStatus: typeof reviewStatus;
  };
  return {
    comments,
    createComment,
    deps,
    listComments,
    logger,
    paginate,
    reviewStatus,
    startFailing: () => {
      failure = options.failure;
    },
  };
}

const tools = [
  {
    tool: "post_review_verdict",
    post: (deps: ReturnType<typeof setup>["deps"]) =>
      postReviewVerdictTool(deps, { ...pr, headSha, summary: "本文" }),
  },
  {
    tool: "post_summary_comment",
    post: (deps: ReturnType<typeof setup>["deps"]) =>
      postSummaryTool(deps, { ...pr, headSha, body: "本文" }),
  },
];

describe.each(tools)("$tool: 投稿結果が不明な失敗", ({ post }) => {
  it.each([
    { name: "500", status: 500 },
    { name: "502", status: 502 },
    { name: "status なし", status: undefined },
  ])("$name でもコメントが作成済みなら reviewed にし、再投稿しない", async ({ status }) => {
    const gh = setup({ failure: httpError(status), created: true });
    gh.startFailing();

    await expect(post(gh.deps)).resolves.toMatchObject({ ok: true });

    expect(gh.createComment).toHaveBeenCalledTimes(1);
    expect(gh.comments).toHaveLength(1);
    expect(gh.reviewStatus.get(pr)).toMatchObject({
      status: "reviewed",
      summaryCommentId: 100,
      headSha,
    });
    expect(gh.logger.warn).toHaveBeenCalledWith(
      "review.comment_confirmed_by_readback",
      expect.objectContaining({ commentId: 100, apiStatus: status }),
    );
  });

  it("前のラウンドに同じ本文のコメントがあっても、今回の投稿と取り違えない", async () => {
    const gh = setup({ failure: httpError(500), created: false });
    await post(gh.deps);
    gh.reviewStatus.markPending(pr, headSha);
    gh.startFailing();

    await expect(post(gh.deps)).rejects.toThrow(/status 500.*not found by readback.*do not resend/);

    expect(gh.comments).toHaveLength(1);
    expect(gh.reviewStatus.get(pr)?.status).toBe("pending");
  });

  it.each([
    { name: "コメントが作成されていない", options: { created: false } },
    { name: "別の App の投稿", options: { created: true, appId: 99 } },
    { name: "App 以外の投稿", options: { created: true, appId: null } },
    { name: "読み戻しに失敗", options: { created: true, readbackError: httpError(503) } },
  ])("$name なら失敗を返し pending のまま", async ({ options }) => {
    const gh = setup({ failure: httpError(500), ...options });
    gh.startFailing();

    await expect(post(gh.deps)).rejects.toThrow(/comment creation is unconfirmed/);

    expect(gh.createComment).toHaveBeenCalledTimes(1);
    expect(gh.reviewStatus.get(pr)?.status).toBe("pending");
  });

  it.each([403, 422, 429])("%i は作成されていないので、読み戻さずに失敗を返す", async (status) => {
    const gh = setup({ failure: httpError(status), created: false });
    gh.startFailing();

    await expect(post(gh.deps)).rejects.toThrow(
      `GitHub API issues.createComment failed (status ${status})`,
    );

    expect(gh.paginate).not.toHaveBeenCalledWith(gh.listComments, expect.anything());
    expect(gh.reviewStatus.get(pr)?.status).toBe("pending");
  });
});
