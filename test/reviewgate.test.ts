import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// The review gate: a thin caller of agentic-job's review.yml, with this
// repository's copies of the bounds and the task, which that workflow reads
// from the base branch (agentic-job's docs/review.md, "Another repository").
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const caller = read(".github/workflows/review.yml");
const refs = [...caller.matchAll(/uses: (\S+)@(\S+)/g)];
const tag = refs[0]?.[2] ?? "";

// The bounds, comments aside: comment-only outputs for this repository's
// main, automatic events for any role (the shared workflow's `if:` narrows
// them to owner, members and collaborators), `/review` only from writers.
// Both may add up to ten inline findings beside the verdict (agentic-job's
// docs/review.md, "Inline findings"): the called workflow requests those
// outputs on every event, and policy refuses a run whose bounds are narrower.
// From v0.6.5, which the caller test below requires, policy parses outputs
// and trigger only under `[github]`; top-level tables fail every run.
const bounds = (name: string) =>
  read(`workflow/${name}.toml`)
    .split("\n")
    .filter((line) => line.trim() && !line.startsWith("#"))
    .join("\n");
const common = (repos: string) => `hosts = ["github.com"]
repos = ${repos}
bases = ["main"]
max_outputs = 11
max_patch_bytes = 1024
max_patch_files = 1
[github.outputs]
add_comment = { max = 1 }
noop = { max = 1 }
create_pull_request_review_comment = { max = 10 }
[github.trigger]`;

describe("review gate", () => {
  // pull_request_target runs with write scopes: safe only while nothing here
  // checks out or runs the head and no secret is handed down. So the caller
  // is pinned whole, comments aside: one job, no steps, no secrets, and only
  // the triggers and grants agentic-job's docs/review.md gives a caller. The
  // `if:` admits every pull request event and `/review` comments; the called
  // workflow narrows both (authors, and who may comment).
  it("the caller runs nothing of the head and passes no secret", () => {
    const lines = caller
      .split("\n")
      .map((line) => line.replace(/ # zizmor: .*$/, ""))
      .filter((line) => line.trim() && !line.trim().startsWith("#"));
    assert.equal(
      lines.join("\n").replace(/@v\d+\.\d+\.\d+$/m, "@TAG"),
      `name: review
on:
  pull_request_target:
    types: [opened, synchronize, reopened, ready_for_review]
  issue_comment:
    types: [created]
permissions: {}
jobs:
  review:
    if: >-
      github.event_name == 'pull_request_target' ||
      (github.event.issue.pull_request && startsWith(github.event.comment.body, '/review'))
    uses: cgwalters-forge/agentic-job/.github/workflows/review.yml@TAG
    permissions:
      contents: read
      issues: read
      pull-requests: write
      actions: read
      id-token: write
      statuses: write`,
    );
  });

  // A release tag, not a branch: the permissions above go to whatever the
  // ref names, and a branch would move under the gate without a review here.
  it("calls agentic-job at a release tag that supports review history", () => {
    assert.deepEqual(
      refs.map((match) => match[1]),
      ["cgwalters-forge/agentic-job/.github/workflows/review.yml"],
    );
    const release = /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag);
    assert.ok(release, "expected a release tag");
    const [major = 0, minor = 0, patch = 0] = release.slice(1).map(Number);
    assert.ok(major > 0 || minor > 6 || (minor === 6 && patch >= 5), "review history needs v0.6.5 or later");
  });

  // For a pin update, run with REVIEW_POLICY_BIN pointing to the verified
  // release binary. The normal unit suite does not fetch or install binaries.
  const policyBin = process.env.REVIEW_POLICY_BIN;
  it("the pinned release admits both review policies", {
    skip: !policyBin && "set REVIEW_POLICY_BIN to the pinned release binary",
  }, () => {
    assert.ok(policyBin);
    const run = (args: string[]) => execFileSync(policyBin, args, { encoding: "utf8" });
    assert.equal(run(["--version"]).trim(), `agentic-job ${tag.slice(1)}`);
    for (const name of ["review", "review-command"]) {
      run([
        "policy",
        "--allow", fileURLToPath(new URL(`../workflow/${name}.toml`, import.meta.url)),
        "--repo", "cgwalters-forge/review",
        "--clone-url", "https://github.com/cgwalters-forge/review",
        "--base", "main",
        "--kind", "analysis",
        "--outputs", "add_comment,noop,create_pull_request_review_comment",
        "--max-outputs", "11",
      ]);
    }
  });

  it("the bounds admit one comment, and inline findings, on one repository only", () => {
    const review = bounds("review");
    const command = bounds("review-command");
    const repos = /^repos = (\["[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+"\])$/m.exec(review)?.[1];
    assert.ok(repos, "repos names exactly one repository");
    assert.equal(
      review,
      `${common(repos)}
events = ["pull_request_target", "pull_request"]
roles = ["all"]
bots = []
forks = true`,
    );
    assert.equal(
      command,
      `${common(repos)}
events = ["issue_comment"]
roles = ["admin", "maintain", "write"]
bots = []
forks = true
commands = ["/review"]`,
    );
  });

  // agentic-job's own task at the called tag, not agent-board's: that one says
  // no person approves after the review, but whether one does here is the
  // owner's merge policy (.github/agentic-job/merge.toml, `person` without
  // it), which the run appends to the task.
  it("the task treats the head as hostile and defers to the merge policy", () => {
    const task = read("workflow/review.md");
    for (const contract of [
      "hostile",
      "Do not modify code",
      "exact admitted head SHA",
      "VERDICT: APPROVE",
      "VERDICT: CHANGES",
      'stated under "Merge policy"',
      "Your output is only a comment",
    ]) {
      assert.ok(task.includes(contract), contract);
    }
    for (const claim of ["no person approves after you", "the merge gate for every change here"]) {
      assert.ok(!task.includes(claim), claim);
    }
  });

  it("blocks concrete regressions and complete misses, not follow-ups", () => {
    const task = read("workflow/review.md").replace(/\s+/g, " ");
    for (const contract of [
      "this diff introduces or makes reachable that makes behavior worse than the base",
      "security hole, data loss or a confirmed dependency-integrity failure this diff introduces or makes reachable, even when the faulty code is unchanged; those always block",
      "a change that does not do its main stated purpose at all",
      "Partial delivery is a follow-up",
      "A dependency or pin bump that fixes something and regresses nothing is approved",
      "edge cases in an off-by-default option this PR adds, which nothing in it enables, are follow-ups",
      "A change to an existing option, enabled or not, keeps the regression bar",
      "VERDICT: APPROVE otherwise, also when important findings and nits remain",
    ]) {
      assert.ok(task.includes(contract), contract);
    }
    assert.doesNotMatch(task, /a blocker requires that the change newly runs third-party code/);
  });

  it("history orders review work without narrowing which current defects block", () => {
    const task = read("workflow/review.md").replace(/\s+/g, " ");
    assert.match(task, /History can guide where to start, not what can block/);
    assert.match(task, /Start with the full PR diff, not a comparison against `last_reviewed_head`/);
    assert.match(task, /Apply the same blocker rules to the whole PR on every review/);
    assert.match(task, /if round one reported a startup crash but missed a wrong result in a core operation, fixing only the crash resolves that finding but the wrong result still blocks/);
    assert.match(task, /A same-head `\/review` must also report a confirmed blocker the earlier review missed/);
    assert.match(task, /put `Resolved: ID` on its own line/);
    assert.doesNotMatch(task, /block only on defects introduced or made reachable since that head/);
  });
});
