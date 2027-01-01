// 結果不明の失敗を読み戻しで確定させる issue comment の投稿

import { randomUUID } from "node:crypto";
import { createIssueComment, GitHubApiError, listIssueComments } from "./rest.js";
import type { WriteContext } from "./write-context.js";

export interface ConfirmedComment {
  commentId: number;
  /** 投稿 API は失敗したが、読み戻しで作成済みと確認した場合に true。 */
  confirmedByReadback: boolean;
}

// 4xx は GitHub が要求を拒否した応答なので、作成されていない。
// octokit は接続断やタイムアウトも status 500 の例外にするため、5xx と同じく結果不明として扱う。
function isOutcomeUnknown(error: unknown): error is GitHubApiError {
  return error instanceof GitHubApiError && (error.status === undefined || error.status >= 500);
}

// 投稿が結果不明で失敗したら、再投稿せずに PR のコメントを 1 回だけ読み戻し、作成済みなら成功とする。
// 本文や時刻では過去ラウンドの同文のコメントや時計のずれと区別できないため、投稿ごとに一意なマーカーで照合する。
export async function createConfirmedIssueComment(
  ctx: WriteContext,
  owner: string,
  repo: string,
  prNumber: number,
  body: string,
): Promise<ConfirmedComment> {
  const marker = `<!-- thread-owl:post:v1:${randomUUID()} -->`;
  try {
    const commentId = await createIssueComment(
      ctx.client,
      owner,
      repo,
      prNumber,
      `${body}\n\n${marker}`,
    );
    return { commentId, confirmedByReadback: false };
  } catch (cause) {
    if (!isOutcomeUnknown(cause)) throw cause;

    const unconfirmed = (reason: string, errorCause: unknown) =>
      new Error(`${cause.message}; comment creation is unconfirmed (${reason}); do not resend`, {
        cause: errorCause,
      });
    let comments: Awaited<ReturnType<typeof listIssueComments>>;
    try {
      comments = await listIssueComments(ctx.client, owner, repo, prNumber);
    } catch (readbackError) {
      throw unconfirmed(
        "readback failed",
        new AggregateError([cause, readbackError], "comment post and readback both failed"),
      );
    }
    const created = comments.find(
      (comment) =>
        comment.appId !== null &&
        String(comment.appId) === ctx.appId &&
        comment.body.split(/\r?\n/).includes(marker),
    );
    if (created === undefined) throw unconfirmed("not found by readback", cause);

    ctx.logger.warn("review.comment_confirmed_by_readback", {
      event: "review.comment_confirmed_by_readback",
      owner,
      repo,
      prNumber,
      commentId: created.id,
      apiStatus: cause.status,
    });
    return { commentId: created.id, confirmedByReadback: true };
  }
}
