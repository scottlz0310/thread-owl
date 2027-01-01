// GitHub REST API operations

import type { GitHubClient } from "./client.js";

// PR の作成者。type は GitHub の user.type（"User" / "Bot" / "Organization" など）。
export interface PullRequestAuthor {
  login: string;
  type: string;
}

// PR の head の repository。fork は「base と別の repository」を表す。
// GitHub の repo.fork は「その repository が fork か」であり、base 自体が fork の場合に
// 同一 repository の PR でも true になるため、base との比較で判定する。
export interface PullRequestHeadRepo {
  fullName: string;
  fork: boolean;
}

export interface PullRequest {
  number: number;
  title: string;
  body: string | null;
  state: string;
  draft: boolean;
  // 作成者。アカウントが削除されていて取得できない場合は null。
  author: PullRequestAuthor | null;
  // repo は head の repository が削除されている場合（削除された fork など）は null。
  head: { sha: string; ref: string; repo: PullRequestHeadRepo | null };
  base: { sha: string; ref: string };
  htmlUrl: string;
}

export interface PullRequestFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch: string | undefined;
}

export interface InlineComment {
  path: string;
  line: number;
  body: string;
}

/** GitHub API 呼び出しの失敗。status は呼び出し側が「拒否された」と「結果不明」を区別するために使う。 */
export class GitHubApiError extends Error {
  readonly status: number | undefined;

  constructor(operation: string, cause: unknown) {
    const status = (cause as { status?: number }).status;
    super(`GitHub API ${operation} failed${status !== undefined ? ` (status ${status})` : ""}`, {
      cause,
    });
    this.name = "GitHubApiError";
    this.status = status;
  }
}

// Octokit 呼び出しを共通ラップし、失敗時に操作名と HTTP status をコンテキストとして付与する。
async function request<T>(operation: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (cause) {
    throw new GitHubApiError(operation, cause);
  }
}

export async function getPullRequest(
  client: GitHubClient,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<PullRequest> {
  const { data } = await request("pulls.get", () =>
    client.rest.pulls.get({ owner, repo, pull_number: prNumber }),
  );
  const headRepo = data.head.repo;
  return {
    number: data.number,
    title: data.title,
    body: data.body,
    state: data.state,
    draft: data.draft ?? false,
    author: data.user ? { login: data.user.login, type: data.user.type } : null,
    head: {
      sha: data.head.sha,
      ref: data.head.ref,
      repo: headRepo
        ? {
            fullName: headRepo.full_name,
            fork: headRepo.full_name.toLowerCase() !== data.base.repo.full_name.toLowerCase(),
          }
        : null,
    },
    base: { sha: data.base.sha, ref: data.base.ref },
    htmlUrl: data.html_url,
  };
}

export async function listPullRequestFiles(
  client: GitHubClient,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<PullRequestFile[]> {
  const files = await request("pulls.listFiles", () =>
    client.rest.paginate(client.rest.pulls.listFiles, {
      owner,
      repo,
      pull_number: prNumber,
      per_page: 100,
    }),
  );
  return files.map((file) => ({
    filename: file.filename,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    patch: file.patch,
  }));
}

export interface ListedPost {
  id: number;
  body: string;
  authorLogin: string | null;
  createdAt: string;
}

export interface ListedIssueComment extends ListedPost {
  // 投稿に使われた GitHub App の id。App 以外の投稿では null。
  appId: number | null;
}

// PR の issue comment を全件（ページネーションを完了して）返す。投稿の照合（相関マーカーの検索）に使う。
export async function listIssueComments(
  client: GitHubClient,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<ListedIssueComment[]> {
  const comments = await request("issues.listComments", () =>
    client.rest.paginate(client.rest.issues.listComments, {
      owner,
      repo,
      issue_number: prNumber,
      per_page: 100,
    }),
  );
  return comments.map((c) => ({
    id: c.id,
    body: c.body ?? "",
    authorLogin: c.user?.login ?? null,
    createdAt: c.created_at,
    appId: c.performed_via_github_app?.id ?? null,
  }));
}

// PR の review を全件（ページネーションを完了して）返す。APPROVE の照合に使う。
export async function listPullRequestReviews(
  client: GitHubClient,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<ListedPost[]> {
  const reviews = await request("pulls.listReviews", () =>
    client.rest.paginate(client.rest.pulls.listReviews, {
      owner,
      repo,
      pull_number: prNumber,
      per_page: 100,
    }),
  );
  return reviews.map((r) => ({
    id: r.id,
    body: r.body ?? "",
    authorLogin: r.user?.login ?? null,
    createdAt: r.submitted_at ?? new Date(0).toISOString(),
  }));
}

// PR 本文へのサマリーコメント（issue comment）を投稿し、作成された comment id を返す。
export async function createIssueComment(
  client: GitHubClient,
  owner: string,
  repo: string,
  prNumber: number,
  body: string,
): Promise<number> {
  const { data } = await request("issues.createComment", () =>
    client.rest.issues.createComment({ owner, repo, issue_number: prNumber, body }),
  );
  return data.id;
}

// インラインレビューコメントを投稿し、作成された comment id を返す。
export async function createReviewComment(
  client: GitHubClient,
  owner: string,
  repo: string,
  prNumber: number,
  commitId: string,
  path: string,
  line: number,
  body: string,
): Promise<number> {
  const { data } = await request("pulls.createReviewComment", () =>
    client.rest.pulls.createReviewComment({
      owner,
      repo,
      pull_number: prNumber,
      commit_id: commitId,
      path,
      line,
      body,
    }),
  );
  return data.id;
}

// PR を APPROVE する。expectedHeadSha を commit_id として渡すことで、
// 呼び出し時点の head と異なる commit を誤 APPROVE するリスクを防ぐ。
export async function approvePullRequest(
  client: GitHubClient,
  owner: string,
  repo: string,
  prNumber: number,
  expectedHeadSha: string,
  body?: string,
): Promise<number> {
  const { data } = await request("pulls.createReview", () =>
    client.rest.pulls.createReview({
      owner,
      repo,
      pull_number: prNumber,
      commit_id: expectedHeadSha,
      event: "APPROVE",
      body: body ?? "",
    }),
  );
  return data.id;
}

// review 全体投稿 / REST レビューコメント返信は現状未使用（将来用）。
export async function createReview(
  _client: GitHubClient,
  _owner: string,
  _repo: string,
  _prNumber: number,
  _body: string,
  _event: "COMMENT" | "APPROVE" | "REQUEST_CHANGES",
  _comments?: InlineComment[],
): Promise<void> {
  throw new Error("not implemented");
}

export async function replyToReviewComment(
  _client: GitHubClient,
  _owner: string,
  _repo: string,
  _prNumber: number,
  _commentId: number,
  _body: string,
): Promise<void> {
  throw new Error("not implemented");
}
