import type {
  ChangesRequestedReview,
  FollowUpFinding,
  FollowUpLedger,
  FollowUpLedgerStore,
  PullRequestSnapshot,
  PullRequestSource,
} from "../packages/core/src/index.js";

/** Ledgers in memory, cloned on the way in and out like a file store. */
export class MemoryLedgerStore implements FollowUpLedgerStore {
  readonly ledgers = new Map<string, FollowUpLedger>();
  /** Fails the next N saves, to stand in for a crash between the RunRecord and the ledger. */
  failSaves = 0;

  async list(): Promise<FollowUpLedger[]> {
    return [...this.ledgers.values()].map((ledger) => structuredClone(ledger));
  }

  async load(repository: string, number: number): Promise<FollowUpLedger | undefined> {
    const ledger = this.ledgers.get(`${repository}#${number}`);
    return ledger === undefined ? undefined : structuredClone(ledger);
  }

  async save(ledger: FollowUpLedger): Promise<void> {
    if (this.failSaves > 0) {
      this.failSaves -= 1;
      throw new Error("ledger write failed");
    }
    this.ledgers.set(`${ledger.repository}#${ledger.number}`, structuredClone(ledger));
  }

  get(repository: string, number: number): FollowUpLedger | undefined {
    return this.ledgers.get(`${repository}#${number}`);
  }
}

export interface FakeReview extends ChangesRequestedReview {
  body: string;
  comments: Array<{ id: number; path?: string; line?: number; body: string }>;
}

/**
 * One fake pull request per number. `reviews` are what the adapter would return after its trust filter, so a test
 * of untrusted authors leaves them out here and tests the filter in the adapter.
 */
export class FakePullRequestSource implements PullRequestSource {
  readonly pullRequests = new Map<number, PullRequestSnapshot>();
  readonly reviews = new Map<number, FakeReview[]>();
  readonly comments: Array<{ number: number; body: string; key: string }> = [];
  readonly replies: Array<{ number: number; commentId: number; body: string; key: string }> = [];
  readonly calls: string[] = [];

  async readPullRequest(_repository: string, number: number): Promise<PullRequestSnapshot> {
    this.calls.push(`read:${number}`);
    const pullRequest = this.pullRequests.get(number);
    if (pullRequest === undefined) throw new Error(`no pull request ${number}`);
    return structuredClone(pullRequest);
  }

  async listChangesRequestedReviews(_repository: string, number: number): Promise<ChangesRequestedReview[]> {
    return (this.reviews.get(number) ?? []).map((review) => ({ id: review.id, author: review.author }));
  }

  async readReviewFindings(_repository: string, number: number, reviewIds: readonly number[]): Promise<FollowUpFinding[]> {
    const findings: FollowUpFinding[] = [];
    for (const review of (this.reviews.get(number) ?? []).filter((candidate) => reviewIds.includes(candidate.id))) {
      findings.push({ id: `review-${review.id}`, kind: "review", author: review.author, body: review.body });
      for (const comment of review.comments) {
        findings.push({
          id: `comment-${comment.id}`,
          kind: "review_comment",
          author: review.author,
          ...(comment.path === undefined ? {} : { path: comment.path }),
          ...(comment.line === undefined ? {} : { line: comment.line }),
          body: comment.body,
        });
      }
    }
    return findings;
  }

  async commentOnPullRequest(_repository: string, number: number, body: string, key: string): Promise<void> {
    if (this.comments.some((comment) => comment.key === key)) return;
    this.comments.push({ number, body, key });
  }

  async replyToReviewComment(_repository: string, number: number, commentId: number, body: string, key: string): Promise<void> {
    if (this.replies.some((reply) => reply.key === key)) return;
    this.replies.push({ number, commentId, body, key });
  }

  async setPullRequestRunning(_repository: string, number: number, running: boolean): Promise<void> {
    this.calls.push(`running:${number}:${running}`);
  }
}

export const FOLLOW_UP_HEAD = "a".repeat(40);

export function autopilotPullRequest(extra: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot {
  return {
    number: 12,
    url: "https://github.com/owner/repo/pull/12",
    state: "open",
    merged: false,
    head: { ref: "aidd/owner-repo-issue-7-run-1", sha: FOLLOW_UP_HEAD, repository: "owner/repo" },
    base: { ref: "main", sha: "b".repeat(40) },
    mergeable_state: "clean",
    ...extra,
  };
}

export function autopilotLedger(extra: Partial<FollowUpLedger> = {}): FollowUpLedger {
  return {
    schema_version: 1,
    repository: "owner/repo",
    number: 12,
    url: "https://github.com/owner/repo/pull/12",
    branch: "aidd/owner-repo-issue-7-run-1",
    origin_run_id: "run-1",
    issue_number: 7,
    created_at: "2026-11-30T00:00:00.000Z",
    runs: [],
    notified: [],
    consecutive_failures: { run: 0 },
    ...extra,
  };
}

/** A succeeded follow-up result that answers each finding id; `fixed` ids cite the commit. */
export function followUpResult(input: {
  runId: string;
  branch: string;
  status?: "succeeded" | "no_changes";
  fixed?: string[];
  rejected?: string[];
  commit?: string;
}) {
  const commit = input.commit ?? "c".repeat(40);
  const dispositions = [
    ...(input.fixed ?? []).map((id) => ({ finding_id: id, status: "fixed", evidence: [commit] })),
    ...(input.rejected ?? []).map((id) => ({ finding_id: id, status: "rejected", rationale: "The current behavior is intended." })),
  ];
  return {
    schema_version: 1 as const,
    run_id: input.runId,
    status: input.status ?? "succeeded",
    finished_at: "2026-11-30T01:00:00.000Z",
    artifacts: {
      ...(input.status === "no_changes" ? {} : { branch: input.branch }),
      dispositions: JSON.stringify(dispositions),
      follow_up_summary: "summary",
      total_cost: "0.5",
    },
  };
}
