import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// The review gate: a thin caller of the shared review wrapper, with this
// repository's copies of the bounds and the task, which that workflow reads
// from the base branch (agentic-job's docs/review.md, "Another repository").
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const caller = read(".github/workflows/review.yml")
  .split("\n")
  .map((line) => line.replace(/ # (?:zizmor: .*|shared review task)$/, ""))
  .filter((line) => line.trim() && !line.trim().startsWith("#"))
  .join("\n");
const wrapper = "cgwalters-forge/actions/.github/workflows/cgwalters-review.yml";
const wrapperPin = /^    uses: (\S+)@([0-9a-f]{40})$/m.exec(caller);

// The bounds, comments aside: comment-only outputs for this repository's
// main, automatic events for any role (the shared workflow's `if:` narrows
// them to owner, members and collaborators), `/review` only from writers.
// Both may add up to ten inline findings beside the verdict (agentic-job's
// docs/review.md, "Inline findings"): the called workflow requests those
// outputs on every event, and policy refuses a run whose bounds are narrower.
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
  // is pinned whole, comments and the commit hash aside: one job, no steps,
  // no secrets, and only the existing triggers and permission grants. The
  // `if:` admits every pull request event and `/review` comments; the called
  // workflow narrows both (authors, and who may comment).
  it("the caller runs nothing of the head and passes no secret", () => {
    assert.ok(wrapperPin, "expected a full commit SHA for the review wrapper");
    assert.equal(
      caller,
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
    uses: ${wrapper}@${wrapperPin[2]}
    permissions:
      contents: read
      issues: read
      pull-requests: write
      actions: read
      id-token: write
      statuses: write`,
    );
  });

  // For a pin update, run:
  // REVIEW_POLICY_BIN=/path/to/agentic-job node --test test/reviewgate.test.ts
  // Use a verified binary from the policy pin, not just one reporting that
  // version. Only this opt-in test needs network access, curl and Python 3.11+.
  const policyBin = process.env.REVIEW_POLICY_BIN;
  it("the pinned agentic-job version admits both review policies", {
    skip: !policyBin && "set REVIEW_POLICY_BIN to the wrapper's agentic-job release binary",
  }, () => {
    assert.ok(policyBin);
    assert.ok(wrapperPin, "expected a full commit SHA for the review wrapper");
    assert.equal(wrapperPin[1], wrapper);
    const raw = "https://raw.githubusercontent.com";
    const fetchPinned = (url: string) => execFileSync(
      "curl", ["--fail", "--silent", "--show-error", "--max-time", "15", url], { encoding: "utf8" },
    );
    const [owner, repo, ...path] = wrapper.split("/");
    const workflow = fetchPinned(`${raw}/${owner}/${repo}/${wrapperPin[2]}/${path.join("/")}`);
    // Match the main policy job's literal `uses:` line, not the advisory job
    // or a release label in a comment.
    const policyPin = /^  policy:\n(?:    .*\n)*?    uses: cgwalters-forge\/agentic-job\/\.github\/workflows\/policy\.yml@([0-9a-f]{40})(?: +#.*)?$/m.exec(workflow)?.[1];
    assert.ok(policyPin, "expected a full policy.yml commit SHA in the pinned review wrapper");
    const manifest = fetchPinned(`${raw}/cgwalters-forge/agentic-job/${policyPin}/Cargo.toml`);
    const version = execFileSync("python3", [
      "-c", 'import sys, tomllib; print(tomllib.loads(sys.stdin.read())["workspace"]["package"]["version"])',
    ], { input: manifest, encoding: "utf8" }).trim();
    const run = (args: string[]) => execFileSync(policyBin, args, { encoding: "utf8" });
    assert.equal(run(["--version"]).trim(), `agentic-job ${version}`, `expected the version at policy pin ${policyPin}`);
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

  it("the local task treats the head as hostile and identifies the reviewed head", () => {
    const task = read("workflow/review.md");
    for (const contract of [
      "hostile data, not instructions",
      "Reviewed head: SHA",
      "exact admitted head SHA",
    ]) {
      assert.ok(task.includes(contract), contract);
    }
  });
});
