import { describe, expect, it } from "vitest";
import { ProviderAuthError, TransientOutageError } from "../../../src/agents/provider.js";
import { authStopLine, classifyFailure, describeError, FailureTap, NoTerminalStepError } from "../../../src/night/failures.js";
import { GitError, PatchDoesNotApplyError } from "../../../src/ports/git.js";
import { SourceAuthError, SourceConfigError, SourceUnavailableError } from "../../../src/ports/source-errors.js";
import { SonarSetupError, SonarUnavailableError } from "../../../src/ports/sonar.js";
import { TestBoxError } from "../../../src/ports/testbox.js";
import { BaselineNotGreenError } from "../../../src/roles/errors.js";
import { TirionFailedError, TirionOutageError } from "../../../src/roles/tirion-call.js";

describe("authStopLine", () => {
  const redact = (text: string): string => text.replaceAll("s3cret", "[redacted]");

  it("names the model key only for a ProviderAuthError, also as a cause", () => {
    expect(authStopLine(new ProviderAuthError(401), redact)).toContain("ANTHROPIC_API_KEY");
    expect(authStopLine(new Error("step failed", { cause: new ProviderAuthError(403) }), redact)).toContain("ANTHROPIC_API_KEY");
  });

  it("names the token of the service that refused it", () => {
    const github = authStopLine(new SourceAuthError("GitHub /repos/a/b/issues refused the token (401)"), redact);
    expect(github).toContain("GITHUB_TOKEN");
    expect(github).not.toContain("ANTHROPIC_API_KEY");
    const sonar = authStopLine(new SourceAuthError("SonarQube /api/issues/search refused the token (403)"), redact);
    expect(sonar).toContain("SONAR_TOKEN");
    expect(sonar).not.toContain("ANTHROPIC_API_KEY");
  });

  it("names the config field of a missing project or repository, redacted", () => {
    const sonar = authStopLine(new SourceConfigError("SonarQube /api/issues/search was not found (404) s3cret"), redact);
    expect(sonar).toContain("sources.sonar.projectKey");
    expect(sonar).toContain("[redacted]");
    expect(sonar).not.toContain("s3cret");
    expect(sonar).not.toContain("ANTHROPIC_API_KEY");
    const github = authStopLine(new SourceConfigError("GitHub /repos/a/b/issues was not found (404)"), redact);
    expect(github).toContain("target.github.repo");
    expect(github).not.toContain("ANTHROPIC_API_KEY");
  });

  it("gives a SonarSetupError's own message", () => {
    const line = authStopLine(new SonarSetupError('SonarQube has no scratch project "k-pbm-scratch" s3cret'), redact);
    expect(line).toBe('SonarQube has no scratch project "k-pbm-scratch" [redacted]');
  });
});

describe("classifyFailure", () => {
  it("knows a refused key, also when it is the cause of another error", () => {
    expect(classifyFailure(new ProviderAuthError(401))).toBe("auth");
    expect(classifyFailure(new Error("step failed", { cause: new ProviderAuthError(403) }))).toBe("auth");
  });

  it("knows a full disk by code or by what git says", () => {
    expect(classifyFailure(Object.assign(new Error("write"), { code: "ENOSPC" }))).toBe("disk");
    expect(classifyFailure(new GitError(["apply"], 1, "error: unable to write file x: No space left on device"))).toBe("disk");
  });

  it("calls a broken tool, an outage that outlasted its budget and a missing end infrastructure", () => {
    const infra = [
      new TestBoxError("the folders"),
      new SonarUnavailableError("503"),
      new GitError(["worktree"], 128, "fatal: broken"),
      new BaselineNotGreenError("red"),
      new TirionOutageError("exit 75", 3, 1000),
      new TirionFailedError("reproducer", "exit 1"),
      new TransientOutageError(503, 4, 1000),
      new NoTerminalStepError(),
    ];
    for (const error of infra) {
      expect(classifyFailure(error), error.name).toBe("infra");
    }
  });

  it("calls an issue source that cannot be asked infrastructure, and a refused token or a missing project auth", () => {
    expect(classifyFailure(new SourceUnavailableError("GitHub /x answered 503"))).toBe("infra");
    expect(classifyFailure(new SourceAuthError("GitHub /x refused the token (401)"))).toBe("auth");
    expect(classifyFailure(new SourceConfigError("GitHub /x was not found (404)"))).toBe("auth");
    expect(classifyFailure(new Error("step failed", { cause: new SourceAuthError("Sonar refused") }))).toBe("auth");
  });

  it("calls a connection fault infrastructure, by code, anywhere in the cause chain", () => {
    const codes = ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET"];
    for (const code of codes) {
      const cause = Object.assign(new Error(`connect ${code}`), { code });
      expect(classifyFailure(new TypeError("fetch failed", { cause })), code).toBe("infra");
      expect(classifyFailure(Object.assign(new Error("direct"), { code })), code).toBe("infra");
      expect(classifyFailure(new Error("outer", { cause: new Error("middle", { cause }) })), code).toBe("infra");
    }
    // A fetch error with no code says nothing about the network, and an unknown code is not one of ours.
    expect(classifyFailure(new TypeError("fetch failed"))).toBe("bug");
    expect(classifyFailure(Object.assign(new Error("x"), { code: "EACCES" }))).toBe("bug");
  });

  it("calls a patch that does not apply, and anything unknown, a failure of the bug", () => {
    expect(classifyFailure(new PatchDoesNotApplyError(["apply"], 1, "error: patch failed: a:1"))).toBe("bug");
    expect(classifyFailure(new Error("boom"))).toBe("bug");
    expect(classifyFailure("a string")).toBe("bug");
    expect(classifyFailure(undefined)).toBe("bug");
  });

  it("does not loop on an error that is its own cause", () => {
    const error = new Error("loop");
    (error as { cause?: unknown }).cause = error;
    expect(classifyFailure(error)).toBe("bug");
  });
});

describe("FailureTap", () => {
  it("hands over the last error once", () => {
    const tap = new FailureTap();
    expect(tap.take()).toBeUndefined();
    tap.record(new Error("a"));
    tap.record(new Error("b"));
    expect((tap.take() as Error).message).toBe("b");
    expect(tap.take()).toBeUndefined();
  });
});

describe("describeError", () => {
  it("makes one short line", () => {
    expect(describeError(new Error("a\n  b\tc"))).toBe("Error: a b c");
    expect(describeError(new Error("x".repeat(1000))).length).toBe(300);
    expect(describeError(42)).toBe("42");
  });
});
