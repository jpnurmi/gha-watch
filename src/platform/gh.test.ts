import { describe, expect, it } from "vitest";
import {
  fetchActiveWorkflowRuns,
  fetchAuthoredOpenPullRequests,
  fetchAuthenticatedUserLogin,
  fetchOpenPullRequests,
  fetchOpenPullRequestsWithChecks,
  fetchPullRequestDetails,
  fetchRateLimit,
  fetchLatestReleaseTag,
  fetchRepositoryCommitSha,
  fetchRepositoryDefaultBranchCiStatus,
  fetchRepositoryDefaultBranch,
  fetchRepositoryIconUrl,
  fetchUserActiveWorkflowRuns,
  fetchWatchState,
  fetchWorkflowDefinitions,
  fetchWorkflowRunsSince,
  isRepositoryCommitAncestor,
  rerunWatch,
  type ShellExecutor,
} from "./gh";

function createExecutor(result: Awaited<ReturnType<ShellExecutor["execute"]>>): {
  executor: ShellExecutor;
  calls: Array<{ program: string; args: string[] }>;
} {
  const calls: Array<{ program: string; args: string[] }> = [];

  return {
    calls,
    executor: {
      async execute(program, args) {
        calls.push({ program, args });
        return result;
      },
    },
  };
}

function createSequenceExecutor(results: Array<Awaited<ReturnType<ShellExecutor["execute"]>>>): {
  executor: ShellExecutor;
  calls: Array<{ program: string; args: string[] }>;
} {
  const calls: Array<{ program: string; args: string[] }> = [];

  return {
    calls,
    executor: {
      async execute(program, args) {
        calls.push({ program, args });
        const result = results.shift();

        if (!result) {
          throw new Error("No fake result queued.");
        }

        return result;
      },
    },
  };
}

function createIncludedResult(
  status: 200 | 304,
  body = "",
  etag = '"test-etag"',
): Awaited<ReturnType<ShellExecutor["execute"]>> {
  return {
    code: status === 304 ? 1 : 0,
    stdout: `HTTP/2.0 ${status} ${status === 304 ? "Not Modified" : "OK"}\r\nEtag: ${etag}\r\n\r\n${body}`,
    stderr: "",
  };
}

describe("fetchWatchState", () => {
  it("fetches run state and pull request references via gh api", async () => {
    const { executor, calls } = createExecutor({
      code: 0,
      stdout: JSON.stringify({
        status: "in_progress",
        conclusion: "",
        display_title: "Run tests",
        name: "CI",
        run_number: 1785,
        head_branch: "feature/build-status",
        head_sha: "abc123",
        created_at: "2026-05-16T12:00:00Z",
        run_started_at: "2026-05-16T12:02:00Z",
        updated_at: "2026-05-16T12:03:00Z",
        html_url: "https://github.com/getsentry/sentry/actions/runs/123",
        pull_requests: [
          {
            number: 51,
            base: { repo: { url: "https://api.github.com/repos/getsentry/sentry" } },
          },
        ],
      }),
      stderr: "",
    });

    await expect(
      fetchWatchState(
        {
          kind: "run",
          owner: "getsentry",
          repo: "sentry",
          runId: "123",
          url: "https://github.com/getsentry/sentry/actions/runs/123",
        },
        executor,
      ),
    ).resolves.toEqual({
      status: "in_progress",
      conclusion: null,
      title: "CI: Run tests",
      metadata: {
        workflowName: "CI",
        runTitle: "Run tests",
        runNumber: "1785",
        branchName: "feature/build-status",
        commitSha: "abc123",
      },
      prNumber: "51",
      timing: {
        queuedAt: "2026-05-16T12:00:00Z",
        startedAt: "2026-05-16T12:02:00Z",
      },
      url: "https://github.com/getsentry/sentry/actions/runs/123",
    });

    expect(calls).toEqual([
      {
        program: "gh",
        args: ["api", "--include", "repos/getsentry/sentry/actions/runs/123"],
      },
    ]);
  });

  it("ignores pull request references from another base repository", async () => {
    const { executor } = createExecutor({
      code: 0,
      stdout: JSON.stringify({
        status: "completed",
        conclusion: "success",
        display_title: "feat: report SDK integrations (#1969)",
        name: "CI",
        head_branch: "master",
        html_url: "https://github.com/getsentry/sentry-native/actions/runs/31382160146",
        pull_requests: [
          {
            number: 22,
            base: { repo: { url: "https://api.github.com/repos/mystaff/sentry-native" } },
          },
        ],
      }),
      stderr: "",
    });

    await expect(
      fetchWatchState(
        {
          kind: "run",
          owner: "getsentry",
          repo: "sentry-native",
          runId: "31382160146",
          url: "https://github.com/getsentry/sentry-native/actions/runs/31382160146",
        },
        executor,
      ),
    ).resolves.not.toHaveProperty("prNumber");
  });

  it("reuses a cached run response after a conditional 304", async () => {
    const target = {
      kind: "run",
      owner: "getsentry",
      repo: "sentry",
      runId: "123",
      url: "https://github.com/getsentry/sentry/actions/runs/123",
    } as const;
    const body = JSON.stringify({
      status: "completed",
      conclusion: "success",
      display_title: "Run tests",
      name: "CI",
      html_url: target.url,
    });
    const { executor, calls } = createSequenceExecutor([
      createIncludedResult(200, body, '"run-v1"'),
      createIncludedResult(304, "", '"run-v1"'),
    ]);

    const first = await fetchWatchState(target, executor);
    const second = await fetchWatchState(target, executor);

    expect(second).toEqual(first);
    expect(calls).toEqual([
      {
        program: "gh",
        args: ["api", "--include", "repos/getsentry/sentry/actions/runs/123"],
      },
      {
        program: "gh",
        args: [
          "api",
          "--include",
          "-H",
          'If-None-Match: "run-v1"',
          "repos/getsentry/sentry/actions/runs/123",
        ],
      },
    ]);
  });

  it("bypasses and replaces a cached run response when forced", async () => {
    const target = {
      kind: "run",
      owner: "getsentry",
      repo: "sentry",
      runId: "123",
      url: "https://github.com/getsentry/sentry/actions/runs/123",
    } as const;
    const failed = JSON.stringify({
      status: "completed",
      conclusion: "failure",
      display_title: "Run tests",
      name: "CI",
      html_url: target.url,
    });
    const successful = JSON.stringify({
      status: "completed",
      conclusion: "success",
      display_title: "Run tests",
      name: "CI",
      html_url: target.url,
    });
    const { executor, calls } = createSequenceExecutor([
      createIncludedResult(200, failed, '"run-v1"'),
      createIncludedResult(200, successful, '"run-v2"'),
      createIncludedResult(304, "", '"run-v2"'),
    ]);

    await expect(fetchWatchState(target, executor)).resolves.toMatchObject({ conclusion: "failure" });
    await expect(fetchWatchState(target, executor, { force: true })).resolves.toMatchObject({ conclusion: "success" });
    await expect(fetchWatchState(target, executor)).resolves.toMatchObject({ conclusion: "success" });

    expect(calls[1]?.args).not.toContain("If-None-Match: \"run-v1\"");
    expect(calls[2]?.args).toContain("If-None-Match: \"run-v2\"");
  });

  it("marks in-progress run state when a child job has already failed", async () => {
    const { executor, calls } = createSequenceExecutor([
      {
        code: 0,
        stdout: JSON.stringify({
          status: "in_progress",
          conclusion: "",
          display_title: "Run tests",
          name: "CI",
          jobs_url: "https://api.github.com/repos/getsentry/sentry/actions/runs/123/jobs",
          html_url: "https://github.com/getsentry/sentry/actions/runs/123",
        }),
        stderr: "",
      },
      {
        code: 0,
        stdout: JSON.stringify({
          jobs: [
            {
              status: "completed",
              conclusion: "failure",
            },
            {
              status: "in_progress",
              conclusion: null,
            },
          ],
        }),
        stderr: "",
      },
    ]);

    await expect(
      fetchWatchState(
        {
          kind: "run",
          owner: "getsentry",
          repo: "sentry",
          runId: "123",
          url: "https://github.com/getsentry/sentry/actions/runs/123",
        },
        executor,
      ),
    ).resolves.toMatchObject({
      status: "in_progress",
      conclusion: null,
      hasFailedChildren: true,
      title: "CI: Run tests",
    });

    expect(calls).toEqual([
      {
        program: "gh",
        args: ["api", "--include", "repos/getsentry/sentry/actions/runs/123"],
      },
      {
        program: "gh",
        args: ["api", "--include", "repos/getsentry/sentry/actions/runs/123/jobs?per_page=100"],
      },
    ]);
  });

  it("bypasses cached failed children during a forced run refresh", async () => {
    const target = {
      kind: "run",
      owner: "getsentry",
      repo: "sentry",
      runId: "123",
      url: "https://github.com/getsentry/sentry/actions/runs/123",
    } as const;
    const run = JSON.stringify({
      status: "in_progress",
      conclusion: "",
      display_title: "Run tests",
      name: "CI",
      jobs_url: "https://api.github.com/repos/getsentry/sentry/actions/runs/123/jobs",
      html_url: target.url,
    });
    const failedJobs = JSON.stringify({
      jobs: [{ status: "completed", conclusion: "failure" }],
    });
    const currentJobs = JSON.stringify({
      jobs: [{ status: "in_progress", conclusion: null }],
    });
    const { executor, calls } = createSequenceExecutor([
      createIncludedResult(200, run, '"run-v1"'),
      createIncludedResult(200, failedJobs, '"jobs-v1"'),
      createIncludedResult(200, run, '"run-v2"'),
      createIncludedResult(200, currentJobs, '"jobs-v2"'),
    ]);

    await expect(fetchWatchState(target, executor)).resolves.toMatchObject({
      hasFailedChildren: true,
    });
    await expect(fetchWatchState(target, executor, { force: true })).resolves.not.toHaveProperty(
      "hasFailedChildren",
    );

    expect(calls[2]?.args).not.toContain('If-None-Match: "run-v1"');
    expect(calls[3]?.args).not.toContain('If-None-Match: "jobs-v1"');
  });

  it("fetches job state via gh api", async () => {
    const { executor, calls } = createExecutor({
      code: 0,
      stdout: JSON.stringify({
        status: "completed",
        conclusion: "failure",
        name: "test (macos)",
        workflow_name: "CI",
        created_at: "2026-05-16T12:00:00Z",
        started_at: "2026-05-16T12:02:00Z",
        completed_at: "2026-05-16T12:09:00Z",
        html_url: "https://github.com/getsentry/sentry/actions/runs/123/job/456",
      }),
      stderr: "",
    });

    await expect(
      fetchWatchState(
        {
          kind: "job",
          owner: "getsentry",
          repo: "sentry",
          runId: "123",
          jobId: "456",
          url: "https://github.com/getsentry/sentry/actions/runs/123/job/456",
        },
        executor,
      ),
    ).resolves.toEqual({
      status: "completed",
      conclusion: "failure",
      title: "CI: test (macos)",
      metadata: {
        workflowName: "CI",
        jobName: "test (macos)",
      },
      timing: {
        queuedAt: "2026-05-16T12:00:00Z",
        startedAt: "2026-05-16T12:02:00Z",
        completedAt: "2026-05-16T12:09:00Z",
      },
      url: "https://github.com/getsentry/sentry/actions/runs/123/job/456",
    });

    expect(calls).toEqual([
      {
        program: "gh",
        args: ["api", "--include", "repos/getsentry/sentry/actions/jobs/456"],
      },
    ]);
  });

  it("fetches pull request check state with one gh pr checks call", async () => {
    const { executor, calls } = createExecutor({
      code: 8,
      stdout: JSON.stringify([
        {
          bucket: "pass",
          startedAt: "2026-05-16T12:00:00Z",
          completedAt: "2026-05-16T12:02:00Z",
        },
        {
          bucket: "pending",
          startedAt: "2026-05-16T12:03:00Z",
          completedAt: null,
        },
        {
          bucket: "skipping",
          startedAt: "0001-01-01T00:00:00Z",
          completedAt: "0001-01-01T00:00:00Z",
        },
      ]),
      stderr: "",
    });

    await expect(
      fetchWatchState(
        {
          kind: "pr",
          owner: "getsentry",
          repo: "sentry",
          prNumber: "51",
          url: "https://github.com/getsentry/sentry/pull/51",
        },
        executor,
      ),
    ).resolves.toEqual({
      status: "in_progress",
      conclusion: null,
      title: "Pull request #51",
      checkCounts: { passed: 2, total: 3, results: { successful: 1, pending: 1, skipped: 1 } },
      prNumber: "51",
      timing: {
        startedAt: "2026-05-16T12:00:00.000Z",
      },
      url: "https://github.com/getsentry/sentry/pull/51",
    });

    expect(calls).toEqual([
      {
        program: "gh",
        args: [
          "pr",
          "checks",
          "51",
          "-R",
          "getsentry/sentry",
          "--json",
          "bucket,completedAt,startedAt,state",
        ],
      },
    ]);
  });

  it("fetches pull request lifecycle details in one batch", async () => {
    const { executor, calls } = createExecutor({
      code: 0,
      stdout: JSON.stringify({
        data: {
          repository0: {
            pullRequest: {
              author: { login: "jpnurmi" },
              headRefName: "feature/draft",
              isDraft: true,
              state: "OPEN",
              title: "Draft pull request",
              stack: { number: 42, size: 5 },
              stackEntry: { position: 2 },
              labels: { nodes: [{ name: "bug", color: "d73a4a", description: "Something is not working" }] },
            },
          },
          repository1: {
            pullRequest: { isDraft: false, state: "OPEN", title: "Ready pull request", labels: { nodes: [] } },
          },
          repository2: {
            pullRequest: { isDraft: false, state: "MERGED", title: "Merged pull request" },
          },
          repository3: {
            pullRequest: { isDraft: false, state: "CLOSED", title: "Closed pull request" },
          },
        },
      }),
      stderr: "",
    });
    const targets = ["51", "52", "53", "54"].map((prNumber) => ({
      kind: "pr" as const,
      owner: "getsentry",
      repo: "sentry",
      prNumber,
      url: `https://github.com/getsentry/sentry/pull/${prNumber}`,
    }));

    await expect(fetchPullRequestDetails(targets, executor)).resolves.toEqual([
      { authorLogin: "jpnurmi", branchName: "feature/draft", state: "draft", title: "Draft pull request", stack: { number: 42, position: 2, size: 5 }, labels: [{ name: "bug", color: "d73a4a", description: "Something is not working" }] },
      { state: "ready", title: "Ready pull request", labels: [] },
      { state: "merged", title: "Merged pull request" },
      { state: "closed", title: "Closed pull request" },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].program).toBe("gh");
    expect(calls[0].args.slice(0, 4)).toEqual([
      "api",
      "graphql",
      "-f",
      expect.stringContaining("pullRequest(number: $number3)"),
    ]);
    expect(calls[0].args).toContain("number3=54");
    expect(calls[0].args[3]).toContain("headRefName");
    expect(calls[0].args[3]).toContain("author { login }");
    expect(calls[0].args[3]).toContain("labels(first: 100) { nodes { name color description } }");
    expect(calls[0].args[3]).toContain("stack { number size } stackEntry { position }");
  });

  it("keeps missing pull request details isolated within a batch", async () => {
    const { executor } = createExecutor({
      code: 0,
      stdout: JSON.stringify({
        data: {
          repository0: { pullRequest: null },
          repository1: {
            pullRequest: { isDraft: false, state: "OPEN", title: "Ready pull request" },
          },
        },
      }),
      stderr: "",
    });

    await expect(
      fetchPullRequestDetails(
        [
          {
            kind: "pr",
            owner: "getsentry",
            repo: "sentry",
            prNumber: "51",
            url: "https://github.com/getsentry/sentry/pull/51",
          },
          {
            kind: "pr",
            owner: "getsentry",
            repo: "sentry",
            prNumber: "52",
            url: "https://github.com/getsentry/sentry/pull/52",
          },
        ],
        executor,
      ),
    ).resolves.toEqual([undefined, { state: "ready", title: "Ready pull request" }]);
  });

  it("bounds pull request detail queries to batches of 50", async () => {
    const firstBatch = Object.fromEntries(Array.from({ length: 50 }, (_, index) => [
      `repository${index}`,
      { pullRequest: { isDraft: false, state: "OPEN", title: `PR ${index + 1}` } },
    ]));
    const { executor, calls } = createSequenceExecutor([
      { code: 0, stdout: JSON.stringify({ data: firstBatch }), stderr: "" },
      {
        code: 0,
        stdout: JSON.stringify({
          data: { repository0: { pullRequest: { isDraft: false, state: "OPEN", title: "PR 51" } } },
        }),
        stderr: "",
      },
    ]);
    const targets = Array.from({ length: 51 }, (_, index) => ({
      kind: "pr" as const,
      owner: "getsentry",
      repo: "sentry",
      prNumber: String(index + 1),
      url: `https://github.com/getsentry/sentry/pull/${index + 1}`,
    }));

    await expect(fetchPullRequestDetails(targets, executor)).resolves.toHaveLength(51);
    expect(calls).toHaveLength(2);
    expect(calls[0].args).toContain("number49=50");
    expect(calls[1].args).toContain("number0=51");
  });

  it("treats failed pull request checks as a parsed watch state", async () => {
    const { executor } = createExecutor({
      code: 1,
      stdout: JSON.stringify([{ bucket: "fail" }]),
      stderr: "",
    });

    await expect(
      fetchWatchState(
        {
          kind: "pr",
          owner: "getsentry",
          repo: "sentry",
          prNumber: "51",
          url: "https://github.com/getsentry/sentry/pull/51",
        },
        executor,
      ),
    ).resolves.toMatchObject({
      status: "completed",
      conclusion: "failure",
    });
  });

  it("keeps a pull request active while failed checks have unfinished siblings", async () => {
    const { executor } = createExecutor({
      code: 1,
      stdout: JSON.stringify([{ bucket: "fail" }, { bucket: "pending" }]),
      stderr: "",
    });

    await expect(
      fetchWatchState(
        {
          kind: "pr",
          owner: "getsentry",
          repo: "sentry-native",
          prNumber: "1968",
          url: "https://github.com/getsentry/sentry-native/pull/1968",
        },
        executor,
      ),
    ).resolves.toMatchObject({
      status: "in_progress",
      conclusion: null,
      hasFailedChildren: true,
    });
  });

  it("does not duplicate matching workflow and run titles", async () => {
    const { executor } = createExecutor({
      code: 0,
      stdout: JSON.stringify({
        status: "in_progress",
        conclusion: "",
        display_title: "CI",
        name: "CI",
        html_url: "https://github.com/jpnurmi/sentry-qml/actions/runs/123",
      }),
      stderr: "",
    });

    await expect(
      fetchWatchState(
        {
          kind: "run",
          owner: "jpnurmi",
          repo: "sentry-qml",
          runId: "123",
          url: "https://github.com/jpnurmi/sentry-qml/actions/runs/123",
        },
        executor,
      ),
    ).resolves.toMatchObject({
      title: "CI",
    });
  });

  it("maps missing gh failures to a dependency error", async () => {
    const executor: ShellExecutor = {
      async execute() {
        throw new Error("program not found");
      },
    };

    await expect(
      fetchWatchState(
        {
          kind: "run",
          owner: "getsentry",
          repo: "sentry",
          runId: "123",
          url: "https://github.com/getsentry/sentry/actions/runs/123",
        },
        executor,
      ),
    ).rejects.toThrow("gh CLI was not found. Install GitHub CLI and try again.");
  });

  it("maps gh auth failures to an auth error", async () => {
    const { executor } = createExecutor({
      code: 4,
      stdout: "",
      stderr: "To get started with GitHub CLI, run: gh auth login",
    });

    await expect(
      fetchWatchState(
        {
          kind: "run",
          owner: "getsentry",
          repo: "sentry",
          runId: "123",
          url: "https://github.com/getsentry/sentry/actions/runs/123",
        },
        executor,
      ),
    ).rejects.toThrow("gh is not authenticated. Run `gh auth login` and try again.");
  });

  it("keeps an ambiguous GitHub 404 recoverable", async () => {
    const { executor } = createExecutor({
      code: 1,
      stdout: "",
      stderr: "gh: Not Found (HTTP 404)",
    });

    await expect(
      fetchWatchState(
        {
          kind: "run",
          owner: "getsentry",
          repo: "sentry",
          runId: "deleted",
          url: "https://github.com/getsentry/sentry/actions/runs/deleted",
        },
        executor,
      ),
    ).rejects.toThrow("gh: Not Found (HTTP 404)");
  });
});

describe("fetchRateLimit", () => {
  it("returns the most depleted API quota", async () => {
    const { executor, calls } = createExecutor({
      code: 0,
      stdout: JSON.stringify({
        resources: {
          core: {
            limit: 5000,
            used: 500,
            remaining: 4500,
            reset: 1786273200,
          },
          graphql: {
            limit: 5000,
            used: 4950,
            remaining: 50,
            reset: 1786275000,
          },
        },
      }),
      stderr: "",
    });

    await expect(fetchRateLimit(executor)).resolves.toEqual({
      resource: "GraphQL",
      limit: 5000,
      used: 4950,
      remaining: 50,
      reset: 1786275000,
    });

    expect(calls).toEqual([
      {
        program: "gh",
        args: ["api", "/rate_limit"],
      },
    ]);
  });

  it.each([null, {}, { resources: null }, { resources: {} }])("rejects missing quotas in %j", async (response) => {
    const { executor } = createExecutor({ code: 0, stdout: JSON.stringify(response), stderr: "" });

    await expect(fetchRateLimit(executor)).rejects.toThrow("gh returned a response without valid REST rate limit.");
  });

  describe.each([
    ["core", "REST"],
    ["graphql", "GraphQL"],
  ])("%s quota validation", (resource, label) => {
    const quota = { limit: 5000, used: 500, remaining: 4500, reset: 1786273200 };

    it.each([undefined, null, {}, "invalid"])("rejects a malformed quota: %j", async (value) => {
      const { executor } = createExecutor({
        code: 0,
        stdout: JSON.stringify({ resources: { core: quota, graphql: quota, [resource]: value } }),
        stderr: "",
      });

      await expect(fetchRateLimit(executor)).rejects.toThrow(`gh returned a response without valid ${label} rate limit.`);
    });

    describe.each(["limit", "used", "remaining", "reset"])("%s", (field) => {
      it.each([undefined, null, "5000", true, {}])("rejects a nonnumeric value: %j", async (value) => {
        const { executor } = createExecutor({
          code: 0,
          stdout: JSON.stringify({
            resources: { core: quota, graphql: quota, [resource]: { ...quota, [field]: value } },
          }),
          stderr: "",
        });

        await expect(fetchRateLimit(executor)).rejects.toThrow(`gh returned a response without valid ${label} rate limit.`);
      });
    });
  });

  it("accepts zero values and compares quotas by remaining fraction", async () => {
    const { executor } = createExecutor({
      code: 0,
      stdout: JSON.stringify({
        resources: {
          core: { limit: 5000, used: 4500, remaining: 500, reset: 0 },
          graphql: { limit: 100, used: 0, remaining: 100, reset: 1786273200 },
        },
      }),
      stderr: "",
    });

    await expect(fetchRateLimit(executor)).resolves.toEqual({
      resource: "REST", limit: 5000, used: 4500, remaining: 500, reset: 0,
    });
  });
});

describe("fetchRepositoryIconUrl", () => {
  it("fetches the repository owner avatar URL via gh api", async () => {
    const { executor, calls } = createExecutor({
      code: 0,
      stdout: JSON.stringify({
        owner: {
          avatar_url: "https://avatars.githubusercontent.com/u/1396951?v=4",
        },
      }),
      stderr: "",
    });

    await expect(
      fetchRepositoryIconUrl(
        {
          owner: "getsentry",
          repo: "sentry-native",
        },
        executor,
      ),
    ).resolves.toBe("https://avatars.githubusercontent.com/u/1396951?v=4");

    expect(calls).toEqual([
      {
        program: "gh",
        args: ["api", "repos/getsentry/sentry-native"],
      },
    ]);
  });
});

describe("fetchRepositoryDefaultBranch", () => {
  it("fetches the repository default branch via gh api", async () => {
    const { executor, calls } = createExecutor({
      code: 0,
      stdout: JSON.stringify({
        default_branch: "main",
      }),
      stderr: "",
    });

    await expect(
      fetchRepositoryDefaultBranch(
        {
          owner: "getsentry",
          repo: "sentry-native",
        },
        executor,
      ),
    ).resolves.toBe("main");

    expect(calls).toEqual([
      {
        program: "gh",
        args: ["api", "repos/getsentry/sentry-native"],
      },
    ]);
  });
});

describe("repository metadata requests", () => {
  const target = { owner: "getsentry", repo: "sentry-native" };
  const avatarUrl = "https://avatars.githubusercontent.com/u/1396951?v=4";
  const result = {
    code: 0,
    stdout: JSON.stringify({ default_branch: "main", owner: { avatar_url: avatarUrl } }),
    stderr: "",
  };

  it("shares concurrent icon and default branch requests", async () => {
    const { executor, calls } = createExecutor(result);

    await expect(Promise.all([
      fetchRepositoryIconUrl(target, executor),
      fetchRepositoryDefaultBranch({ owner: "GetSentry", repo: "Sentry-Native" }, executor),
    ])).resolves.toEqual([avatarUrl, "main"]);
    expect(calls).toEqual([{ program: "gh", args: ["api", "repos/getsentry/sentry-native"] }]);
  });

  it("keeps repositories and executors separate", async () => {
    const first = createExecutor(result);
    const second = createExecutor(result);

    await Promise.all([
      fetchRepositoryIconUrl(target, first.executor),
      fetchRepositoryDefaultBranch({ ...target, repo: "sentry" }, first.executor),
      fetchRepositoryDefaultBranch({ ...target, owner: "jpnurmi" }, first.executor),
      fetchRepositoryDefaultBranch(target, second.executor),
    ]);

    expect(first.calls).toHaveLength(3);
    expect(second.calls).toHaveLength(1);
  });

  it("fetches fresh metadata after a request completes", async () => {
    const { executor, calls } = createSequenceExecutor([
      result,
      { ...result, stdout: JSON.stringify({ default_branch: "develop" }) },
    ]);

    await expect(fetchRepositoryIconUrl(target, executor)).resolves.toBe(avatarUrl);
    await expect(fetchRepositoryDefaultBranch(target, executor)).resolves.toBe("develop");
    expect(calls).toHaveLength(2);
  });

  it.each([
    [{ code: 1, stdout: "", stderr: "gh auth login" }, "gh is not authenticated. Run `gh auth login` and try again."],
    [{ code: 0, stdout: "invalid JSON", stderr: "" }, "gh returned invalid JSON."],
  ])("retries after a shared failure: %j", async (failure, message) => {
    const { executor, calls } = createSequenceExecutor([failure, result]);
    const icon = fetchRepositoryIconUrl(target, executor);
    const branch = fetchRepositoryDefaultBranch(target, executor);

    await Promise.all([
      expect(icon).rejects.toThrow(message),
      expect(branch).rejects.toThrow(message),
    ]);
    expect(calls).toHaveLength(1);
    await expect(fetchRepositoryDefaultBranch(target, executor)).resolves.toBe("main");
    expect(calls).toHaveLength(2);
  });

  it("validates each field independently", async () => {
    const { executor, calls } = createExecutor({
      ...result, stdout: JSON.stringify({ owner: { avatar_url: avatarUrl } }),
    });
    const branch = fetchRepositoryDefaultBranch(target, executor);
    const icon = fetchRepositoryIconUrl(target, executor);

    await Promise.all([
      expect(branch).rejects.toThrow("gh returned a response without repository default branch."),
      expect(icon).resolves.toBe(avatarUrl),
    ]);
    expect(calls).toHaveLength(1);
  });
});

describe("fetchLatestReleaseTag", () => {
  it("fetches the latest release tag via gh api", async () => {
    const { executor, calls } = createExecutor({
      code: 0,
      stdout: JSON.stringify({ tag_name: "v0.1.0" }),
      stderr: "",
    });

    await expect(fetchLatestReleaseTag(
      { owner: "jpnurmi", repo: "gha-watch" },
      executor,
    )).resolves.toBe("v0.1.0");
    expect(calls).toEqual([{
      program: "gh",
      args: ["api", "--include", "repos/jpnurmi/gha-watch/releases/latest"],
    }]);
  });

  it("reports no release when the latest release is missing", async () => {
    const { executor } = createExecutor({
      code: 1,
      stdout: "",
      stderr: "gh: Not Found (HTTP 404)",
    });

    await expect(fetchLatestReleaseTag(
      { owner: "jpnurmi", repo: "gha-watch" },
      executor,
    )).resolves.toBeUndefined();
  });
});

describe("fetchRepositoryCommitSha", () => {
  it("fetches the requested repository ref", async () => {
    const { executor, calls } = createExecutor({
      code: 0,
      stdout: JSON.stringify({ sha: "abc123" }),
      stderr: "",
    });

    await expect(fetchRepositoryCommitSha(
      { owner: "getsentry", repo: "sentry" },
      "release/1.0",
      executor,
    )).resolves.toBe("abc123");
    expect(calls).toEqual([{
      program: "gh",
      args: ["api", "--include", "repos/getsentry/sentry/commits/release%2F1.0"],
    }]);
  });
});

describe("isRepositoryCommitAncestor", () => {
  it("recognizes a descendant commit via the repository comparison", async () => {
    const { executor, calls } = createExecutor(createIncludedResult(
      200,
      JSON.stringify({ status: "ahead" }),
    ));

    await expect(isRepositoryCommitAncestor(
      { owner: "getsentry", repo: "sentry" },
      "1111111111111111111111111111111111111111",
      "2222222222222222222222222222222222222222",
      executor,
    )).resolves.toBe(true);
    expect(calls).toEqual([{
      program: "gh",
      args: [
        "api",
        "--include",
        "repos/getsentry/sentry/compare/1111111111111111111111111111111111111111...2222222222222222222222222222222222222222",
      ],
    }]);
  });

  it("rejects a commit behind the ancestor", async () => {
    const { executor } = createExecutor(createIncludedResult(
      200,
      JSON.stringify({ status: "behind" }),
    ));

    await expect(isRepositoryCommitAncestor(
      { owner: "getsentry", repo: "sentry" },
      "1111111111111111111111111111111111111111",
      "2222222222222222222222222222222222222222",
      executor,
    )).resolves.toBe(false);
  });
});

describe("fetchRepositoryDefaultBranchCiStatus", () => {
  it("summarizes the latest known default branch workflow run in two requests", async () => {
    const { executor, calls } = createSequenceExecutor([
      {
        code: 0,
        stdout: JSON.stringify({
          sha: "abc123",
        }),
        stderr: "",
      },
      {
        code: 0,
        stdout: JSON.stringify({
          workflow_runs: [{
            id: 101,
            display_title: "Build main",
            event: "push",
            name: "CI",
            head_branch: "main",
            head_sha: "abc123",
            status: "completed",
            conclusion: "success",
            created_at: "2026-05-17T12:00:00Z",
            updated_at: "2026-05-17T12:05:00Z",
            html_url: "https://github.com/getsentry/sentry/actions/runs/101",
            workflow_id: 201,
          }, {
            id: 102,
            display_title: "Lint main",
            event: "push",
            name: "Lint",
            head_branch: "main",
            head_sha: "abc123",
            status: "completed",
            conclusion: "skipped",
            created_at: "2026-05-17T12:01:00Z",
            updated_at: "2026-05-17T12:06:00Z",
            html_url: "https://github.com/getsentry/sentry/actions/runs/102",
            workflow_id: 202,
          }],
        }),
        stderr: "",
      },
    ]);

    await expect(
      fetchRepositoryDefaultBranchCiStatus(
        { owner: "getsentry", repo: "sentry" },
        { defaultBranch: "main" },
        executor,
      ),
    ).resolves.toEqual({
      tone: "success",
      label: "Passing",
      description: "main: 2 workflows passed",
      defaultBranch: "main",
      commitSha: "abc123",
      updatedAt: "2026-05-17T12:06:00.000Z",
      url: "https://github.com/getsentry/sentry/actions/runs/101",
      workflows: [
        {
          tone: "success",
          label: "Passing",
          description: "CI passed",
          name: "CI",
          updatedAt: "2026-05-17T12:05:00Z",
          url: "https://github.com/getsentry/sentry/actions/runs/101",
        },
        {
          tone: "success",
          label: "Skipped",
          description: "Lint skipped",
          name: "Lint",
          updatedAt: "2026-05-17T12:06:00Z",
          url: "https://github.com/getsentry/sentry/actions/runs/102",
        },
      ],
    });

    expect(calls).toEqual([
      {
        program: "gh",
        args: ["api", "--include", "repos/getsentry/sentry/commits/main"],
      },
      {
        program: "gh",
        args: [
          "api",
          "--include",
          "repos/getsentry/sentry/actions/runs",
          "--method",
          "GET",
          "-f",
          "branch=main",
          "-f",
          "head_sha=abc123",
          "-f",
          "event=push",
          "-F",
          "per_page=100",
        ],
      },
    ]);
  });

  it("reuses cached default branch CI responses after conditional 304s", async () => {
    const commit = JSON.stringify({ sha: "abc123" });
    const runs = JSON.stringify({
      workflow_runs: [{
        id: 101,
        display_title: "Build main",
        event: "push",
        name: "CI",
        head_branch: "main",
        head_sha: "abc123",
        status: "completed",
        conclusion: "success",
        updated_at: "2026-05-17T12:05:00Z",
        html_url: "https://github.com/getsentry/sentry/actions/runs/101",
        workflow_id: 201,
      }],
    });
    const { executor, calls } = createSequenceExecutor([
      createIncludedResult(200, commit, '"commit-v1"'),
      createIncludedResult(200, runs, '"runs-v1"'),
      createIncludedResult(304, "", '"commit-v1"'),
      createIncludedResult(304, "", '"runs-v1"'),
    ]);
    const target = { owner: "getsentry", repo: "sentry" };

    const first = await fetchRepositoryDefaultBranchCiStatus(target, { defaultBranch: "main" }, executor);
    const second = await fetchRepositoryDefaultBranchCiStatus(target, { defaultBranch: "main" }, executor);

    expect(second).toEqual(first);
    expect(calls[2].args).toEqual([
      "api",
      "--include",
      "-H",
      'If-None-Match: "commit-v1"',
      "repos/getsentry/sentry/commits/main",
    ]);
    expect(calls[3].args).toContain('If-None-Match: "runs-v1"');
  });

  it("uses a prefetched commit without requesting it again", async () => {
    const { executor, calls } = createExecutor({
      code: 0,
      stdout: JSON.stringify({ workflow_runs: [] }),
      stderr: "",
    });

    await expect(fetchRepositoryDefaultBranchCiStatus(
      { owner: "getsentry", repo: "sentry" },
      { commitSha: "abc123", defaultBranch: "main" },
      executor,
    )).resolves.toMatchObject({
      commitSha: "abc123",
      defaultBranch: "main",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toContain("head_sha=abc123");
  });

  it("ignores same-branch workflow runs that are not push builds for the latest commit", async () => {
    const { executor } = createSequenceExecutor([
      {
        code: 0,
        stdout: JSON.stringify({
          default_branch: "main",
        }),
        stderr: "",
      },
      {
        code: 0,
        stdout: JSON.stringify({
          sha: "abc123",
        }),
        stderr: "",
      },
      {
        code: 0,
        stdout: JSON.stringify({
          workflow_runs: [{
            display_title: "Build main",
            event: "push",
            name: "CI",
            head_branch: "main",
            head_sha: "abc123",
            status: "completed",
            conclusion: "success",
            updated_at: "2026-05-17T12:05:00Z",
            html_url: "https://github.com/getsentry/sentry/actions/runs/123",
          }, {
            display_title: "Deploy main",
            event: "push",
            name: "Deploy",
            head_branch: "main",
            head_sha: "older456",
            status: "in_progress",
            conclusion: "",
            updated_at: "2026-05-17T12:06:00Z",
            html_url: "https://github.com/getsentry/sentry/actions/runs/456",
          }, {
            display_title: "Manual release",
            event: "workflow_dispatch",
            name: "Release",
            head_branch: "main",
            head_sha: "abc123",
            status: "in_progress",
            conclusion: "",
            updated_at: "2026-05-17T12:07:00Z",
            html_url: "https://github.com/getsentry/sentry/actions/runs/789",
          }],
        }),
        stderr: "",
      },
    ]);

    await expect(fetchRepositoryDefaultBranchCiStatus({ owner: "getsentry", repo: "sentry" }, {}, executor)).resolves.toMatchObject({
      tone: "success",
      label: "Passing",
      description: "main: 1 workflow passed",
      commitSha: "abc123",
      url: "https://github.com/getsentry/sentry/actions/runs/123",
      workflows: [
        {
          tone: "success",
          label: "Passing",
          description: "CI passed",
          name: "CI",
          updatedAt: "2026-05-17T12:05:00Z",
          url: "https://github.com/getsentry/sentry/actions/runs/123",
        },
      ],
    });
  });

  it("marks default branch CI pending when the latest workflow run has not completed", async () => {
    const { executor } = createSequenceExecutor([
      {
        code: 0,
        stdout: JSON.stringify({
          default_branch: "main",
        }),
        stderr: "",
      },
      {
        code: 0,
        stdout: JSON.stringify({
          sha: "abc123",
        }),
        stderr: "",
      },
      {
        code: 0,
        stdout: JSON.stringify({
          workflow_runs: [{
            display_title: "Build main",
            event: "push",
            name: "CI",
            head_branch: "main",
            head_sha: "abc123",
            status: "in_progress",
            conclusion: "",
            updated_at: "2026-05-17T12:05:00Z",
            html_url: "https://github.com/getsentry/sentry/actions/runs/123",
          }],
        }),
        stderr: "",
      },
    ]);

    await expect(fetchRepositoryDefaultBranchCiStatus({ owner: "getsentry", repo: "sentry" }, {}, executor)).resolves.toMatchObject({
      tone: "pending",
      label: "Pending",
      description: "main: 1 workflow pending",
      commitSha: "abc123",
      url: "https://github.com/getsentry/sentry/actions/runs/123",
      workflows: [
        {
          tone: "pending",
          label: "Pending",
          description: "CI is in progress",
          name: "CI",
          updatedAt: "2026-05-17T12:05:00Z",
          url: "https://github.com/getsentry/sentry/actions/runs/123",
        },
      ],
    });
  });

  it("marks default branch CI failing when the latest workflow run did not pass", async () => {
    const { executor } = createSequenceExecutor([
      {
        code: 0,
        stdout: JSON.stringify({
          default_branch: "main",
        }),
        stderr: "",
      },
      {
        code: 0,
        stdout: JSON.stringify({
          sha: "abc123",
        }),
        stderr: "",
      },
      {
        code: 0,
        stdout: JSON.stringify({
          workflow_runs: [{
            display_title: "Build main",
            event: "push",
            name: "CI",
            head_branch: "main",
            head_sha: "abc123",
            status: "completed",
            conclusion: "failure",
            updated_at: "2026-05-17T12:05:00Z",
            html_url: "https://github.com/getsentry/sentry/actions/runs/123",
          }],
        }),
        stderr: "",
      },
    ]);

    await expect(fetchRepositoryDefaultBranchCiStatus({ owner: "getsentry", repo: "sentry" }, {}, executor)).resolves.toMatchObject({
      tone: "failure",
      label: "Failing",
      description: "main: 1 workflow failing",
      commitSha: "abc123",
      url: "https://github.com/getsentry/sentry/actions/runs/123",
      workflows: [
        {
          tone: "failure",
          label: "Failing",
          description: "CI failure",
          name: "CI",
          updatedAt: "2026-05-17T12:05:00Z",
          url: "https://github.com/getsentry/sentry/actions/runs/123",
        },
      ],
    });
  });
});

describe("fetchAuthenticatedUserLogin", () => {
  it("fetches the authenticated GitHub user login via gh api", async () => {
    const { executor, calls } = createExecutor({
      code: 0,
      stdout: JSON.stringify({
        login: "jpnurmi",
      }),
      stderr: "",
    });

    await expect(fetchAuthenticatedUserLogin(executor)).resolves.toBe("jpnurmi");

    expect(calls).toEqual([
      {
        program: "gh",
        args: ["api", "user"],
      },
    ]);
  });
});

describe("fetchOpenPullRequests", () => {
  it("fetches open pull requests through gh and sorts them by update time", async () => {
    const { executor, calls } = createExecutor({
      code: 0,
      stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: [
        {
          number: 51,
          title: "Older PR",
          isDraft: false,
          author: { login: "octocat" },
          headRefName: "older-pr",
          updatedAt: "2026-05-16T12:00:00Z",
          url: "https://github.com/getsentry/sentry/pull/51",
        },
        {
          number: 52,
          title: "Newer PR",
          isDraft: true,
          author: { login: "jpnurmi" },
          headRefName: "newer-pr",
          updatedAt: "2026-05-17T12:00:00Z",
          url: "https://github.com/getsentry/sentry/pull/52",
        },
      ] } } } }),
      stderr: "",
    });

    await expect(
      fetchOpenPullRequests(
        {
          owner: "getsentry",
          repo: "sentry",
        },
        executor,
      ),
    ).resolves.toEqual([
      {
        number: "52",
        title: "Newer PR",
        isDraft: true,
        authorLogin: "jpnurmi",
        headBranch: "newer-pr",
        updatedAt: "2026-05-17T12:00:00Z",
        url: "https://github.com/getsentry/sentry/pull/52",
      },
      {
        number: "51",
        title: "Older PR",
        isDraft: false,
        authorLogin: "octocat",
        headBranch: "older-pr",
        updatedAt: "2026-05-16T12:00:00Z",
        url: "https://github.com/getsentry/sentry/pull/51",
      },
    ]);

    expect(calls).toHaveLength(1);
    expect(calls[0].program).toBe("gh");
    expect(calls[0].args.slice(0, 2)).toEqual(["api", "graphql"]);
    expect(calls[0].args[3]).toContain("pullRequests(states: OPEN, first: 100");
    expect(calls[0].args[3]).toContain("stack { number size } stackEntry { position }");
    expect(calls[0].args[3]).not.toContain("commits(");
    expect(calls[0].args).toContain("owner=getsentry");
    expect(calls[0].args).toContain("repo=sentry");
  });

  it("includes current check snapshots in the repository pull request query", async () => {
    const { executor, calls } = createExecutor({
      code: 0,
      stdout: JSON.stringify({ data: { search: { nodes: [
        {
          number: 51,
          title: "Batch pull request checks",
          labels: { nodes: [{ name: "enhancement", color: "A2EEEF", description: null }] },
          stack: { number: 42, size: 5 },
          stackEntry: { position: 2 },
          isDraft: false,
          commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [
            {
              __typename: "CheckRun",
              name: "CI",
              checkSuite: { workflowRun: { workflow: { name: "Build" } } },
              status: "COMPLETED",
              conclusion: "CANCELLED",
              startedAt: "2026-05-17T11:00:00Z",
              completedAt: "2026-05-17T11:02:00Z",
            },
            {
              __typename: "CheckRun",
              name: "CI",
              checkSuite: { workflowRun: { workflow: { name: "Build" } } },
              status: "COMPLETED",
              conclusion: "SUCCESS",
              startedAt: "2026-05-17T12:00:00Z",
              completedAt: "2026-05-17T12:02:00Z",
            },
            {
              __typename: "StatusContext",
              context: "Code review",
              state: "PENDING",
              startedAt: "2026-05-17T12:01:00Z",
            },
          ] } } } }] },
          url: "https://github.com/getsentry/sentry/pull/51",
        },
      ] } } }),
      stderr: "",
    });

    await expect(
      fetchOpenPullRequestsWithChecks(
        { owner: "getsentry", repo: "sentry" },
        { author: "@me" },
        executor,
      ),
    ).resolves.toMatchObject([
      {
        stack: { number: 42, position: 2, size: 5 },
        labels: [{ name: "enhancement", color: "a2eeef" }],
        checkSnapshot: {
          status: "in_progress",
          conclusion: null,
          checkCounts: { passed: 1, total: 2 },
          title: "Pull request #51",
          prNumber: "51",
          timing: { startedAt: "2026-05-17T12:00:00.000Z" },
          url: "https://github.com/getsentry/sentry/pull/51",
        },
      },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toContain("search=repo:getsentry/sentry is:pr is:open author:@me sort:updated-desc");
    expect(calls[0].args[3]).toContain("search(query: $search, type: ISSUE, first: 100)");
    expect(calls[0].args[3]).toContain("stack { number size } stackEntry { position }");
    expect(calls[0].args[3]).toContain("commits(last: 1)");
    expect(calls[0].args[3]).toContain("contexts(first: 100)");
    expect(calls[0].args[3]).toContain("totalCount checkRunCountsByState { state count } statusContextCountsByState { state count }");
    expect(calls[0].args[3]).toContain("labels(first: 100) { nodes { name color description } }");
  });

  it("classifies stale and startup failure check conclusions as failures", async () => {
    const targets = [
      { number: 51, conclusion: "STALE" },
      { number: 52, conclusion: "STARTUP_FAILURE" },
    ];
    const { executor } = createExecutor({
      code: 0,
      stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: targets.map(({ number, conclusion }) => ({
        number,
        title: `Pull request ${String(number)}`,
        isDraft: false,
        commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{
          __typename: "CheckRun",
          name: "CI",
          checkSuite: { workflowRun: { workflow: { name: "Build" } } },
          status: "COMPLETED",
          conclusion,
          startedAt: "2026-05-17T12:00:00Z",
          completedAt: "2026-05-17T12:02:00Z",
        }] } } } }] },
        url: `https://github.com/getsentry/sentry/pull/${String(number)}`,
      })) } } } }),
      stderr: "",
    });

    const pullRequests = await fetchOpenPullRequestsWithChecks(
      { owner: "getsentry", repo: "sentry" },
      {},
      executor,
    );

    expect(pullRequests.map((pullRequest) => pullRequest.checkSnapshot)).toMatchObject([
      { status: "completed", conclusion: "failure", prNumber: "51" },
      { status: "completed", conclusion: "failure", prNumber: "52" },
    ]);
  });

  it("drops malformed pull requests from the gh response", async () => {
    const { executor } = createExecutor({
      code: 0,
      stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: [
        { number: 51, title: "Valid PR", isDraft: false, url: "https://github.com/getsentry/sentry/pull/51" },
        { number: 0, title: "Invalid number", isDraft: false, url: "https://github.com/getsentry/sentry/pull/0" },
        { number: 52, title: "", isDraft: false, url: "https://github.com/getsentry/sentry/pull/52" },
      ] } } } }),
      stderr: "",
    });

    await expect(fetchOpenPullRequests({ owner: "getsentry", repo: "sentry" }, executor)).resolves.toEqual([
      {
        number: "51",
        title: "Valid PR",
        isDraft: false,
        url: "https://github.com/getsentry/sentry/pull/51",
      },
    ]);
  });
});

describe("fetchAuthoredOpenPullRequests", () => {
  it("searches the authenticated user's open pull requests across repositories", async () => {
    const { executor, calls } = createExecutor({
      code: 0,
      stdout: JSON.stringify([
        {
          number: 52,
          title: "Newer PR",
          isDraft: true,
          updatedAt: "2026-08-18T12:00:00Z",
          url: "https://github.com/getsentry/relay/pull/52",
          repository: { nameWithOwner: "getsentry/relay" },
        },
        {
          number: 51,
          title: "Older PR",
          isDraft: false,
          updatedAt: "2026-08-17T12:00:00Z",
          url: "https://github.com/getsentry/sentry/pull/51",
          repository: { nameWithOwner: "getsentry/sentry" },
        },
        {
          number: 50,
          title: "Missing repository",
          isDraft: false,
          url: "https://github.com/getsentry/seer/pull/50",
        },
      ]),
      stderr: "",
    });

    await expect(fetchAuthoredOpenPullRequests(executor)).resolves.toEqual([
      {
        owner: "getsentry",
        repo: "relay",
        number: "52",
        title: "Newer PR",
        isDraft: true,
        updatedAt: "2026-08-18T12:00:00Z",
        url: "https://github.com/getsentry/relay/pull/52",
      },
      {
        owner: "getsentry",
        repo: "sentry",
        number: "51",
        title: "Older PR",
        isDraft: false,
        updatedAt: "2026-08-17T12:00:00Z",
        url: "https://github.com/getsentry/sentry/pull/51",
      },
    ]);
    expect(calls).toEqual([
      {
        program: "gh",
        args: [
          "search",
          "prs",
          "--author",
          "@me",
          "--state",
          "open",
          "--sort",
          "updated",
          "--order",
          "desc",
          "--limit",
          "100",
          "--json",
          "number,title,isDraft,updatedAt,url,repository",
        ],
      },
    ]);
  });
});

describe("fetchWorkflowDefinitions", () => {
  it("fetches workflows through gh and sorts them by name", async () => {
    const { executor, calls } = createExecutor({
      code: 0,
      stdout: JSON.stringify([
        { name: "CodeQL", path: ".github/workflows/codeql.yml", state: "active" },
        { name: "CI", path: ".github/workflows/ci.yml", state: "active" },
        { name: "CI", path: ".github/workflows/ci-duplicate.yml", state: "active" },
        { name: "", path: ".github/workflows/malformed.yml", state: "active" },
      ]),
      stderr: "",
    });

    await expect(fetchWorkflowDefinitions({ owner: "getsentry", repo: "sentry" }, executor)).resolves.toEqual([
      {
        name: "CI",
        path: ".github/workflows/ci.yml",
        state: "active",
      },
      {
        name: "CodeQL",
        path: ".github/workflows/codeql.yml",
        state: "active",
      },
    ]);

    expect(calls).toEqual([
      {
        program: "gh",
        args: [
          "workflow",
          "list",
          "-R",
          "getsentry/sentry",
          "--limit",
          "100",
          "--json",
          "name,path,state",
        ],
      },
    ]);
  });
});

describe("fetchActiveWorkflowRuns", () => {
  it("fetches active workflow runs through gh and sorts them by update time", async () => {
    const { executor, calls } = createSequenceExecutor([
      {
        code: 0,
        stdout: JSON.stringify([
          {
            databaseId: 101,
            number: 1784,
            displayTitle: "Older run",
            workflowName: "CI",
            headBranch: "main",
            status: "queued",
            createdAt: "2026-05-17T10:00:00Z",
            updatedAt: "2026-05-17T10:05:00Z",
            url: "https://github.com/getsentry/sentry/actions/runs/101",
          },
        ]),
        stderr: "",
      },
      {
        code: 0,
        stdout: JSON.stringify([
          {
            databaseId: 102,
            number: 1785,
            displayTitle: "Newer run",
            workflowName: "Deploy",
            headBranch: "release/0.2",
            status: "in_progress",
            createdAt: "2026-05-17T11:00:00Z",
            updatedAt: "2026-05-17T11:05:00Z",
            url: "https://github.com/getsentry/sentry/actions/runs/102",
          },
        ]),
        stderr: "",
      },
    ]);

    await expect(fetchActiveWorkflowRuns({ owner: "getsentry", repo: "sentry" }, executor)).resolves.toEqual([
      {
        runId: "102",
        runNumber: "1785",
        title: "Deploy: Newer run",
        workflowName: "Deploy",
        status: "in_progress",
        branchName: "release/0.2",
        createdAt: "2026-05-17T11:00:00Z",
        updatedAt: "2026-05-17T11:05:00Z",
        url: "https://github.com/getsentry/sentry/actions/runs/102",
      },
      {
        runId: "101",
        runNumber: "1784",
        title: "CI: Older run",
        workflowName: "CI",
        status: "queued",
        branchName: "main",
        createdAt: "2026-05-17T10:00:00Z",
        updatedAt: "2026-05-17T10:05:00Z",
        url: "https://github.com/getsentry/sentry/actions/runs/101",
      },
    ]);

    expect(calls).toEqual([
      {
        program: "gh",
        args: [
          "run",
          "list",
          "-R",
          "getsentry/sentry",
          "--status",
          "queued",
          "--limit",
          "100",
          "--json",
          "databaseId,number,displayTitle,event,workflowName,headBranch,status,createdAt,updatedAt,url",
        ],
      },
      {
        program: "gh",
        args: [
          "run",
          "list",
          "-R",
          "getsentry/sentry",
          "--status",
          "in_progress",
          "--limit",
          "100",
          "--json",
          "databaseId,number,displayTitle,event,workflowName,headBranch,status,createdAt,updatedAt,url",
        ],
      },
    ]);
  });

  it("fetches active manually dispatched workflow runs triggered by a user", async () => {
    const { executor, calls } = createSequenceExecutor([
      {
        code: 0,
        stdout: JSON.stringify([
          {
            databaseId: 101,
            displayTitle: "Manual run",
            event: "workflow_dispatch",
            workflowName: "CI",
            headBranch: "feature/pr-watch",
            status: "queued",
            updatedAt: "2026-05-17T10:05:00Z",
            url: "https://github.com/getsentry/sentry/actions/runs/101",
          },
          {
            databaseId: 102,
            displayTitle: "Pull request run",
            event: "pull_request",
            workflowName: "CI",
            headBranch: "main",
            status: "queued",
            updatedAt: "2026-05-17T10:06:00Z",
            url: "https://github.com/getsentry/sentry/actions/runs/102",
          },
        ]),
        stderr: "",
      },
      {
        code: 0,
        stdout: "[]",
        stderr: "",
      },
    ]);

    await expect(
      fetchUserActiveWorkflowRuns({ owner: "getsentry", repo: "sentry" }, "jpnurmi", executor),
    ).resolves.toEqual([
      {
        runId: "101",
        title: "CI: Manual run",
        event: "workflow_dispatch",
        workflowName: "CI",
        status: "queued",
        branchName: "feature/pr-watch",
        updatedAt: "2026-05-17T10:05:00Z",
        url: "https://github.com/getsentry/sentry/actions/runs/101",
      },
    ]);

    expect(calls).toEqual([
      {
        program: "gh",
        args: [
          "run",
          "list",
          "-R",
          "getsentry/sentry",
          "--status",
          "queued",
          "--limit",
          "100",
          "--user",
          "jpnurmi",
          "--json",
          "databaseId,number,displayTitle,event,workflowName,headBranch,status,createdAt,updatedAt,url",
        ],
      },
      {
        program: "gh",
        args: [
          "run",
          "list",
          "-R",
          "getsentry/sentry",
          "--status",
          "in_progress",
          "--limit",
          "100",
          "--user",
          "jpnurmi",
          "--json",
          "databaseId,number,displayTitle,event,workflowName,headBranch,status,createdAt,updatedAt,url",
        ],
      },
    ]);
  });

  it("drops malformed workflow runs from the gh response", async () => {
    const { executor } = createSequenceExecutor([
      {
        code: 0,
        stdout: JSON.stringify([
          {
            databaseId: 101,
            displayTitle: "Valid run",
            workflowName: "CI",
            status: "queued",
            url: "https://github.com/getsentry/sentry/actions/runs/101",
          },
          {
            databaseId: 0,
            displayTitle: "Invalid run id",
            workflowName: "CI",
            status: "queued",
            url: "https://github.com/getsentry/sentry/actions/runs/0",
          },
          {
            databaseId: 102,
            displayTitle: "",
            workflowName: "",
            status: "queued",
            url: "https://github.com/getsentry/sentry/actions/runs/102",
          },
        ]),
        stderr: "",
      },
      {
        code: 0,
        stdout: "[]",
        stderr: "",
      },
    ]);

    await expect(fetchActiveWorkflowRuns({ owner: "getsentry", repo: "sentry" }, executor)).resolves.toEqual([
      {
        runId: "101",
        title: "CI: Valid run",
        workflowName: "CI",
        status: "queued",
        url: "https://github.com/getsentry/sentry/actions/runs/101",
      },
    ]);
  });
});

describe("fetchWorkflowRunsSince", () => {
  it("paginates workflow runs across statuses and preserves terminal metadata", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      run_number: index + 1700,
      display_title: `Run ${index + 1}`,
      name: "CI",
      event: index === 0 ? "workflow_dispatch" : "push",
      actor: { login: "jpnurmi" },
      head_branch: "main",
      head_sha: "abc123",
      status: index === 0 ? "completed" : "in_progress",
      conclusion: index === 0 ? "success" : null,
      created_at: `2026-08-12T10:00:${String(index % 60).padStart(2, "0")}Z`,
      run_started_at: "2026-08-12T10:00:01Z",
      updated_at: "2026-08-12T10:00:10Z",
      html_url: `https://github.com/getsentry/sentry/actions/runs/${index + 1}`,
      ...(index === 0 ? {
        pull_requests: [{
          number: 51,
          base: { repo: { full_name: "getsentry/sentry" } },
          user: { login: "jpnurmi" },
        }, {
          number: 99,
          base: { repo: { full_name: "octocat/other" } },
          user: { login: "octocat" },
        }],
      } : {}),
    }));
    const { executor, calls } = createSequenceExecutor([
      {
        code: 0,
        stdout: JSON.stringify({ total_count: 101, workflow_runs: firstPage }),
        stderr: "",
      },
      {
        code: 0,
        stdout: JSON.stringify({
          total_count: 101,
          workflow_runs: [{
            id: 101,
            display_title: "Queued run",
            name: "Deploy",
            event: "push",
            head_branch: "main",
            status: "queued",
            conclusion: null,
            created_at: "2026-08-12T10:02:00Z",
            updated_at: "2026-08-12T10:02:00Z",
            html_url: "https://github.com/getsentry/sentry/actions/runs/101",
          }],
        }),
        stderr: "",
      },
    ]);

    const runs = await fetchWorkflowRunsSince(
      { owner: "getsentry", repo: "sentry" },
      "2026-08-12T09:55:00.000Z",
      "2026-08-12T10:05:00.000Z",
      executor,
    );

    expect(runs).toHaveLength(101);
    expect(runs[0]).toEqual({
      runId: "1",
      runNumber: "1700",
      title: "CI: Run 1",
      runTitle: "Run 1",
      event: "workflow_dispatch",
      pullRequests: [{ number: "51", authorLogin: "jpnurmi" }],
      workflowName: "CI",
      actorLogin: "jpnurmi",
      status: "completed",
      conclusion: "success",
      branchName: "main",
      commitSha: "abc123",
      createdAt: "2026-08-12T10:00:00Z",
      startedAt: "2026-08-12T10:00:01Z",
      updatedAt: "2026-08-12T10:00:10Z",
      url: "https://github.com/getsentry/sentry/actions/runs/1",
    });
    expect(runs.at(-1)).toMatchObject({
      runId: "101",
      status: "queued",
      conclusion: null,
    });
    expect(calls.map((call) => call.args.at(-1))).toEqual(["page=1", "page=2"]);
    expect(calls[0].args).toEqual([
      "api",
      "repos/getsentry/sentry/actions/runs",
      "--method",
      "GET",
      "-f",
      "created=2026-08-12T09:55:00.000Z..2026-08-12T10:05:00.000Z",
      "-F",
      "per_page=100",
      "-F",
      "page=1",
    ]);
  });

  it("reports a failed later page instead of returning a partial scan", async () => {
    const page = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      display_title: `Run ${index + 1}`,
      name: "CI",
      status: "completed",
      conclusion: "success",
      created_at: "2026-08-12T10:00:00Z",
      html_url: `https://github.com/getsentry/sentry/actions/runs/${index + 1}`,
    }));
    const { executor } = createSequenceExecutor([
      {
        code: 0,
        stdout: JSON.stringify({ total_count: 101, workflow_runs: page }),
        stderr: "",
      },
      { code: 1, stdout: "", stderr: "network failure" },
    ]);

    await expect(fetchWorkflowRunsSince(
      { owner: "getsentry", repo: "sentry" },
      "2026-08-12T09:55:00.000Z",
      "2026-08-12T10:05:00.000Z",
      executor,
    )).rejects.toThrow("network failure");
  });
});

describe("rerunWatch", () => {
  it("reruns only failed jobs for a run watch", async () => {
    const { executor, calls } = createExecutor({ code: 0, stdout: "", stderr: "" });

    await rerunWatch(
      {
        kind: "run",
        owner: "getsentry",
        repo: "sentry",
        runId: "123",
        url: "https://github.com/getsentry/sentry/actions/runs/123",
      },
      "failed",
      executor,
    );

    expect(calls).toEqual([
      {
        program: "gh",
        args: ["run", "rerun", "123", "--failed", "-R", "getsentry/sentry"],
      },
    ]);
  });

  it("reruns all jobs for a run watch", async () => {
    const { executor, calls } = createExecutor({ code: 0, stdout: "", stderr: "" });

    await rerunWatch(
      {
        kind: "run",
        owner: "getsentry",
        repo: "sentry",
        runId: "123",
        url: "https://github.com/getsentry/sentry/actions/runs/123",
      },
      "all",
      executor,
    );

    expect(calls).toEqual([
      {
        program: "gh",
        args: ["run", "rerun", "123", "-R", "getsentry/sentry"],
      },
    ]);
  });

  it("reruns failed jobs for a job watch when the run id is known", async () => {
    const { executor, calls } = createExecutor({ code: 0, stdout: "", stderr: "" });

    await rerunWatch(
      {
        kind: "job",
        owner: "getsentry",
        repo: "sentry",
        runId: "123",
        jobId: "456",
        url: "https://github.com/getsentry/sentry/actions/runs/123/job/456",
      },
      "failed",
      executor,
    );

    expect(calls).toEqual([
      {
        program: "gh",
        args: ["run", "rerun", "123", "--failed", "-R", "getsentry/sentry"],
      },
    ]);
  });

  it("reruns only failed GitHub Actions jobs for a pull request", async () => {
    const { executor, calls } = createSequenceExecutor([
      {
        code: 1,
        stdout: JSON.stringify([
          {
            bucket: "fail",
            link: "https://github.com/getsentry/sentry/actions/runs/123/job/456",
          },
          {
            bucket: "pass",
            link: "https://github.com/getsentry/sentry/actions/runs/789/job/1011",
          },
          {
            bucket: "fail",
            link: "https://github.com/getsentry/sentry/actions/runs/123/job/457",
          },
          {
            bucket: "fail",
            link: "https://github.com/getsentry/sentry/actions/runs/789/job/1012",
          },
          {
            bucket: "fail",
            link: "https://checks.example.com/build/42",
          },
        ]),
        stderr: "",
      },
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: "", stderr: "" },
    ]);

    await rerunWatch(
      {
        kind: "pr",
        owner: "getsentry",
        repo: "sentry",
        prNumber: "51",
        url: "https://github.com/getsentry/sentry/pull/51",
      },
      "failed",
      executor,
    );

    expect(calls).toEqual([
      {
        program: "gh",
        args: ["pr", "checks", "51", "-R", "getsentry/sentry", "--json", "bucket,link"],
      },
      {
        program: "gh",
        args: ["run", "rerun", "123", "--failed", "-R", "getsentry/sentry"],
      },
      {
        program: "gh",
        args: ["run", "rerun", "789", "--failed", "-R", "getsentry/sentry"],
      },
    ]);
  });

  it("reruns all jobs in failed GitHub Actions runs for a pull request", async () => {
    const { executor, calls } = createSequenceExecutor([
      {
        code: 1,
        stdout: JSON.stringify([
          {
            bucket: "fail",
            link: "https://github.com/getsentry/sentry/actions/runs/123/job/456",
          },
          {
            bucket: "pass",
            link: "https://github.com/getsentry/sentry/actions/runs/789/job/1011",
          },
        ]),
        stderr: "",
      },
      { code: 0, stdout: "", stderr: "" },
    ]);

    await rerunWatch(
      {
        kind: "pr",
        owner: "getsentry",
        repo: "sentry",
        prNumber: "51",
        url: "https://github.com/getsentry/sentry/pull/51",
      },
      "all",
      executor,
    );

    expect(calls).toEqual([
      {
        program: "gh",
        args: ["pr", "checks", "51", "-R", "getsentry/sentry", "--json", "bucket,link"],
      },
      {
        program: "gh",
        args: ["run", "rerun", "123", "-R", "getsentry/sentry"],
      },
    ]);
  });

  it("reruns all jobs in cancelled GitHub Actions runs for a pull request", async () => {
    const { executor, calls } = createSequenceExecutor([
      {
        code: 1,
        stdout: JSON.stringify([
          {
            bucket: "cancel",
            link: "https://github.com/getsentry/sentry/actions/runs/123/job/456",
          },
          {
            bucket: "cancel",
            link: "https://checks.example.com/build/42",
          },
          {
            bucket: "pass",
            link: "https://github.com/getsentry/sentry/actions/runs/789/job/1011",
          },
        ]),
        stderr: "",
      },
      { code: 0, stdout: "", stderr: "" },
    ]);

    await rerunWatch(
      {
        kind: "pr",
        owner: "getsentry",
        repo: "sentry",
        prNumber: "51",
        url: "https://github.com/getsentry/sentry/pull/51",
      },
      "all",
      executor,
    );

    expect(calls).toEqual([
      {
        program: "gh",
        args: ["pr", "checks", "51", "-R", "getsentry/sentry", "--json", "bucket,link"],
      },
      {
        program: "gh",
        args: ["run", "rerun", "123", "-R", "getsentry/sentry"],
      },
    ]);
  });

  it("rejects pull requests without failed GitHub Actions jobs", async () => {
    const { executor, calls } = createExecutor({
      code: 1,
      stdout: JSON.stringify([
        { bucket: "fail", link: "https://checks.example.com/build/42" },
        {
          bucket: "pass",
          link: "https://github.com/getsentry/sentry/actions/runs/123/job/456",
        },
      ]),
      stderr: "",
    });

    await expect(
      rerunWatch(
        {
          kind: "pr",
          owner: "getsentry",
          repo: "sentry",
          prNumber: "51",
          url: "https://github.com/getsentry/sentry/pull/51",
        },
        "failed",
        executor,
      ),
    ).rejects.toThrow("No failed GitHub Actions jobs were found for this pull request.");

    expect(calls).toHaveLength(1);
  });

  it("rejects job watches without a run id", async () => {
    const { executor, calls } = createExecutor({ code: 0, stdout: "", stderr: "" });

    await expect(
      rerunWatch(
        {
          kind: "job",
          owner: "getsentry",
          repo: "sentry",
          jobId: "456",
          url: "https://github.com/getsentry/sentry/runs/456",
        },
        "failed",
        executor,
      ),
    ).rejects.toThrow("This job link does not include a workflow run id.");

    expect(calls).toEqual([]);
  });
});

describe("pull request check counts", () => {
  it.each([
    { buckets: ["pass", "pass"], counts: { passed: 2, total: 2, results: { successful: 2 } } },
    { buckets: ["pass", "skipping", "pending", "fail", "cancel"], counts: {
      passed: 2, total: 5, results: { successful: 1, skipped: 1, pending: 1, failing: 1, cancelled: 1 },
    } },
    { buckets: ["fail", "pending"], counts: { passed: 0, total: 2, results: { failing: 1, pending: 1 } } },
    { buckets: [], counts: undefined },
  ])("counts $buckets without another request", async ({ buckets, counts }) => {
    const { executor, calls } = createExecutor({
      code: 0,
      stdout: JSON.stringify(buckets.map((bucket) => ({ bucket }))),
      stderr: "",
    });
    const snapshot = await fetchWatchState({
      kind: "pr", owner: "getsentry", repo: "sentry", prNumber: "51",
      url: "https://github.com/getsentry/sentry/pull/51",
    }, executor);

    expect(snapshot.checkCounts).toEqual(counts);
    expect(calls).toHaveLength(1);
  });

  it("includes checks beyond the first page in counts and status", async () => {
    const { executor, calls } = createExecutor({
      code: 0,
      stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: [{
        number: 51,
        title: "Large check suite",
        url: "https://github.com/getsentry/sentry/pull/51",
        commits: { nodes: [{ commit: { statusCheckRollup: { contexts: {
          totalCount: 137,
          checkRunCountsByState: [
            { state: "SUCCESS", count: 130 },
            { state: "SKIPPED", count: 2 },
            { state: "NEUTRAL", count: 1 },
            { state: "FAILURE", count: 1 },
            { state: "IN_PROGRESS", count: 1 },
            { state: "CANCELLED", count: 0 },
          ],
          statusContextCountsByState: [{ state: "SUCCESS", count: 1 }, { state: "PENDING", count: 1 }],
          nodes: Array.from({ length: 100 }, (_, index) => ({
            name: `Check ${index}`, status: "COMPLETED", conclusion: "SUCCESS",
            startedAt: "2026-05-17T12:00:00Z", completedAt: "2026-05-17T12:02:00Z",
          })),
        } } } }] },
      }] } } } }),
      stderr: "",
    });

    const [pullRequest] = await fetchOpenPullRequestsWithChecks({ owner: "getsentry", repo: "sentry" }, {}, executor);

    expect(pullRequest.checkSnapshot).toMatchObject({
      status: "in_progress", conclusion: null, hasFailedChildren: true,
      checkCounts: { passed: 134, total: 137, results: { successful: 131, skipped: 2, neutral: 1, failing: 1, pending: 2 } },
      timing: { startedAt: "2026-05-17T12:00:00.000Z" },
    });
    expect(pullRequest.checkSnapshot?.timing?.completedAt).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("keeps skipped and neutral results separate during individual polling", async () => {
    const { executor, calls } = createExecutor({
      code: 0,
      stdout: JSON.stringify([
        { bucket: "pass", state: "SUCCESS" },
        { bucket: "skipping", state: "SKIPPED" },
        { bucket: "skipping", state: "NEUTRAL" },
      ]),
      stderr: "",
    });
    const snapshot = await fetchWatchState({
      kind: "pr", owner: "getsentry", repo: "sentry", prNumber: "51",
      url: "https://github.com/getsentry/sentry/pull/51",
    }, executor);

    expect(snapshot.checkCounts).toEqual({
      passed: 3, total: 3, results: { successful: 1, skipped: 1, neutral: 1 },
    });
    expect(calls).toHaveLength(1);
  });
});
