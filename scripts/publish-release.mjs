/**
 * Publishes the installers CI just built as a GitHub Release (DCH-2).
 *
 * Run by the `publish` job in ci.yml, which only exists for commits on `main`.
 * That makes this the one part of the pipeline a pull request can't exercise,
 * so the decisions live here, where they can be unit-tested, rather than in
 * workflow shell. Everything that touches GitHub goes through the injected
 * `gh`.
 *
 * Every build gets its own release, and a published release is never edited or
 * deleted: re-running the job for a build that is already out does nothing.
 */

import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { walk } from "./package-extension.mjs";

const execFileAsync = promisify(execFile);

/** The version alone can't be the tag: it is the build date, so two builds on
 *  one day share it. The commit is what tells them apart. */
export function releaseTag(version, commit) {
  if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
    throw new Error(`not a YY.M.D version: ${JSON.stringify(version)}`);
  }
  if (!/^[0-9a-f]{7,40}$/.test(commit ?? "")) {
    throw new Error(`not a short commit hash: ${JSON.stringify(commit)}`);
  }
  return `v${version}-${commit}`;
}

/** Exactly one of each kind. A release missing one looks complete on the page,
 *  and two would leave the reader guessing which is current. */
export function selectInstallers(files) {
  return [".msi", "-setup.exe"].map((suffix) => {
    const matches = files.filter((f) => f.endsWith(suffix));
    if (matches.length !== 1) {
      throw new Error(
        `expected one *${suffix} installer, found ${matches.length}: ${files.join(", ") || "no files"}`,
      );
    }
    return matches[0];
  });
}

export function releaseNotes({ version, commit, sha, repo }) {
  return `Diecast Hunter ${version}, built from [${commit}](https://github.com/${repo}/commit/${sha}). The app shows the same version and commit in its title bar.

**To install on Windows 11,** download the file ending in \`-setup.exe\` and run it. If you installed from the \`.msi\` before, use the \`.msi\` again.

The installers are not signed, so Windows SmartScreen warns the first time. Choose **More info**, then **Run anyway**.
`;
}

/** "published", "draft", or null when there is no release for the tag. */
async function releaseState(gh, repo, tag) {
  try {
    const out = await gh([
      "release",
      "view",
      tag,
      "--repo",
      repo,
      "--json",
      "isDraft",
    ]);
    return JSON.parse(out).isDraft ? "draft" : "published";
  } catch (e) {
    // Only "not found" means it's safe to create one. An expired token or an
    // API outage must fail the job, not read as a missing release.
    if (/release not found/i.test(`${e.stderr ?? ""}${e.message}`)) return null;
    throw e;
  }
}

export async function publishRelease({
  version,
  commit,
  sha,
  repo,
  dir,
  gh,
  log = console.log,
}) {
  const tag = releaseTag(version, commit);
  const installers = selectInstallers(await walk(dir));

  const state = await releaseState(gh, repo, tag);
  if (state === "published") {
    log(`${tag} is already published; leaving it as it is.`);
    return { tag, created: false };
  }
  if (state === "draft") {
    // `gh release create` uploads to a draft and then publishes it, so a draft
    // here is a run that was cancelled halfway. It was never public.
    log(`Removing the unfinished draft of ${tag}.`);
    await gh(["release", "delete", tag, "--repo", repo, "--yes"]);
  }

  // Set explicitly because GitHub's own choice compares versions, and between
  // two same-day builds that compares commit hashes. Re-running an old
  // workflow must not put an old build behind the "latest" link either.
  const head = (
    await gh(["api", `repos/${repo}/commits/main`, "--jq", ".sha"])
  ).trim();

  await gh([
    "release",
    "create",
    tag,
    ...installers.map((f) => path.join(dir, f)),
    "--repo",
    repo,
    "--target",
    sha,
    "--title",
    `Diecast Hunter ${version} (${commit})`,
    "--notes",
    releaseNotes({ version, commit, sha, repo }),
    `--latest=${head === sha}`,
  ]);
  log(`Published https://github.com/${repo}/releases/tag/${tag}`);
  return { tag, created: true };
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const { RELEASE_VERSION, RELEASE_COMMIT, GITHUB_SHA, GITHUB_REPOSITORY } =
    process.env;
  publishRelease({
    version: RELEASE_VERSION,
    commit: RELEASE_COMMIT,
    sha: GITHUB_SHA,
    repo: GITHUB_REPOSITORY,
    dir: process.argv[2] ?? "installers",
    gh: async (args) => (await execFileAsync("gh", args)).stdout,
  }).catch((e) => {
    console.error(e.stderr || e.message);
    process.exit(1);
  });
}
