import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  publishRelease,
  releaseTag,
  selectInstallers,
} from "./publish-release.mjs";

const SHA = "0a9e262978a8509d3eb711e6aea57c2221f08528";
const MSI = "msi/Diecast Hunter_26.12.23_x64_en-US.msi";
const EXE = "nsis/Diecast Hunter_26.12.23_x64-setup.exe";

describe("releaseTag", () => {
  it("shows the version and the commit", () => {
    expect(releaseTag("26.12.23", "0a9e262")).toBe("v26.12.23-0a9e262");
  });

  it("tells two builds on the same day apart", () => {
    expect(releaseTag("26.12.23", "0a9e262")).not.toBe(
      releaseTag("26.12.23", "fea8c2d"),
    );
  });

  it("refuses a build that would not match a clean commit", () => {
    expect(() => releaseTag("26.12.23", "0a9e262-dirty")).toThrow(/commit/);
    expect(() => releaseTag("26.12.23", "unknown")).toThrow(/commit/);
    expect(() => releaseTag("", "0a9e262")).toThrow(/version/);
    expect(() => releaseTag(undefined, undefined)).toThrow(/version/);
  });
});

describe("selectInstallers", () => {
  it("finds one of each kind", () => {
    expect(selectInstallers([EXE, MSI])).toEqual([MSI, EXE]);
  });

  it("fails when one is missing or there are two of a kind", () => {
    expect(() => selectInstallers([MSI])).toThrow(/-setup\.exe/);
    expect(() => selectInstallers([])).toThrow(/no files/);
    expect(() => selectInstallers([MSI, EXE, "msi/old.msi"])).toThrow(
      /found 2/,
    );
  });
});

describe("publishRelease", () => {
  let dir;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "dch-release-"));
    for (const f of [MSI, EXE]) {
      await mkdir(path.dirname(path.join(dir, f)), { recursive: true });
      await writeFile(path.join(dir, f), "installer");
    }
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  /** `view` is what `gh release view` prints, or an error it exits with. */
  async function publish({ view, head = SHA }) {
    const calls = [];
    const gh = async (args) => {
      calls.push(args);
      if (args[0] === "api") return `${head}\n`;
      if (args[1] === "view") {
        if (view instanceof Error) throw view;
        return view;
      }
      return "";
    };
    const result = await publishRelease({
      version: "26.12.23",
      commit: "0a9e262",
      sha: SHA,
      repo: "owner/repo",
      dir,
      gh,
      log: () => {},
    });
    const create = calls.find((c) => c[1] === "create");
    return { result, create, verbs: calls.map((c) => c[1]) };
  }

  const notFound = Object.assign(new Error("Command failed: gh"), {
    stderr: "release not found\n",
  });

  it("creates a release for the built commit with both installers", async () => {
    const { result, create } = await publish({ view: notFound });
    expect(result).toEqual({ tag: "v26.12.23-0a9e262", created: true });
    expect(create).toEqual(
      expect.arrayContaining([
        "v26.12.23-0a9e262",
        path.join(dir, MSI),
        path.join(dir, EXE),
        "Diecast Hunter 26.12.23 (0a9e262)",
        "--latest=true",
      ]),
    );
    expect(create[create.indexOf("--target") + 1]).toBe(SHA);
  });

  it("leaves a published release alone", async () => {
    const { result, verbs } = await publish({ view: '{"isDraft":false}' });
    expect(result.created).toBe(false);
    expect(verbs).toEqual(["view"]);
  });

  it("replaces the draft a cancelled run left behind", async () => {
    const { result, verbs } = await publish({ view: '{"isDraft":true}' });
    expect(result.created).toBe(true);
    expect(verbs).toContain("delete");
    expect(verbs.indexOf("delete")).toBeLessThan(verbs.indexOf("create"));
  });

  it("does not mark an older commit as latest", async () => {
    const { create } = await publish({ view: notFound, head: "f".repeat(40) });
    expect(create).toContain("--latest=false");
  });

  it("fails on any other GitHub error instead of creating a release", async () => {
    await expect(
      publish({ view: new Error("HTTP 401: Bad credentials") }),
    ).rejects.toThrow(/401/);
  });
});

// The workflow can't be run from a test, and a pull request never reaches the
// publish job, so its guards are pinned as text.
describe("ci.yml", () => {
  it("lets only the publish job write, and only on main", async () => {
    const file = new URL("../.github/workflows/ci.yml", import.meta.url);
    const yml = (await readFile(file, "utf8")).replace(/\r\n/g, "\n");
    const [before, publish] = yml.split(/^ {2}publish:\n/m);

    expect(before).toMatch(/^permissions:\n {2}contents: read\n/m);
    expect(before).not.toMatch(/: write\b/);
    expect(publish).toMatch(/^ {4}permissions:\n {6}contents: write\n/m);
    expect(publish.match(/: write\b/g)).toHaveLength(1);
    // Nothing may follow it, or the checks above would cover two jobs.
    expect(publish).not.toMatch(/^ {2}\w+:/m);

    expect(publish).toContain("needs: [installer]");
    expect(publish).toContain(
      "if: github.event_name != 'pull_request' && github.ref == 'refs/heads/main'",
    );
    expect(before).toContain("needs: [frontend, worker, rust]");
  });
});
