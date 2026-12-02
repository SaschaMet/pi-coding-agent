import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { childEnv } from "../.pi/security/glab-guard-cli.ts";
import { checkGlabArgs } from "../.pi/security/glab-policy.ts";
import { CRASHING_CLIS, DECIDED_EXIT_1, runLauncherWithCli } from "./helpers/guard-launcher.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const guardPath = path.join(repoRoot, ".pi/bin/glab-guard");
const REPO = "https://git.eon-cds.de/sales-php-websvc/zam";

const allowed = (line: string[], argv: string[] = line) => {
	const d = checkGlabArgs(line);
	expect(d.allow, `${line.join(" ")} → ${d.allow ? "" : d.reason}`).toBe(true);
	if (d.allow) expect(d.argv).toEqual(argv);
};
const refused = (line: string[], reason?: RegExp) => {
	const d = checkGlabArgs(line);
	expect(d.allow, line.join(" ")).toBe(false);
	if (!d.allow && reason) expect(d.reason, line.join(" ")).toMatch(reason);
};

describe("glab merge request reads", () => {
	it("allows mr view, list and diff with -R as group/project or a full URL", () => {
		allowed(["mr", "view", "402", "-R", REPO, "--comments", "-F", "json"]);
		allowed(["mr", "view", "13", "--repo=sales-php-websvc/api-documentation", "--unresolved"]);
		allowed(["mr", "view", "415", `-R${REPO}`]);
		allowed(["mr", "list", "-R", REPO, "--reviewer", "someone", "-P", "50"]);
		allowed(["mr", "diff", "402", "-R", REPO, "--raw"]);
	});

	it("refuses mr commands without -R, with a bad repo, or with write/browser flags", () => {
		refused(["mr", "view", "402"], /needs -R/);
		refused(["mr", "view", "402", "-R", "a/../b"], /not group\/project/);
		refused(["mr", "view", "402", "-R", "http://evil/a/b"], /not group\/project/);
		refused(["mr", "view", "402", "-R", REPO, "--web"], /unknown flag --web/);
		refused(["mr", "view", "402", "-R", REPO, "-cs"], /combined short flags/);
		refused(["mr", "view", "-R", REPO], /takes 1 argument/);
	});

	it("refuses every write and unknown subcommand", () => {
		for (const line of [
			["mr", "approve", "402", "-R", REPO],
			["mr", "merge", "402", "-R", REPO],
			["mr", "note", "402", "-R", REPO, "-m", "hi"],
			["mr", "create"],
			["repo", "clone", "a/b"],
			["auth", "login"],
			["config", "get", "token"],
			["token", "create", "x"],
			["variable", "get", "X"],
		])
			refused(line, /not on the read-only allow-list/);
	});
});

describe("glab api", () => {
	it("forces GET and keeps literal fields", () => {
		const ep = "projects/sales-php-websvc%2Fzam/merge_requests/402/discussions";
		allowed(["api", ep], ["api", ep, "--method", "GET"]);
		allowed(["api", ep, "--paginate", "-f", "per_page=100"], ["api", ep, "--paginate", "-f", "per_page=100", "--method", "GET"]);
		allowed(["api", ep, "-X", "get", "--hostname", "git.eon-cds.de"]);
		allowed(["api", ep, "-F", "per_page=100"], ["api", ep, "-F", "per_page=100", "--method", "GET"]);
	});

	it("refuses other methods, file inputs, headers, GraphQL and URL tricks", () => {
		const ep = "projects/1/merge_requests";
		refused(["api", ep, "-X", "POST"], /not GET/);
		refused(["api", ep, "--method=DELETE"], /not GET/);
		refused(["api", ep, "-F", "body=@/Users/x/.config/glab-cli/config.yml"], /read a file/);
		refused(["api", ep, "--field=body=@-"], /read a file/);
		refused(["api", ep, "-f", "x=@/Users/x/.config/glab-cli/config.yml"], /read a file/);
		refused(["api", ep, "--raw-field", "x=@-"], /read a file/);
		refused(["api", ep, "--input", "file.json"], /unknown flag --input/);
		refused(["api", ep, "--form", "file=@x"], /unknown flag --form/);
		refused(["api", ep, "-H", "X-Http-Method-Override: POST"], /unknown flag -H/);
		refused(["api", "graphql", "-f", "query=mutation{}"], /GraphQL/);
		refused(["api", "https://evil.example/api/v4/user"], /not a URL/);
		refused(["api", "projects/1/../../user"], /segments/);
		refused(["api", "projects//1"], /segments/);
		refused(["api", "projects/%2e%2e/user"], /segments/);
		refused(["api", ep, "--hostname", "evil.example/x"], /not a host name/);
		refused(["api", ep, "-f", "novalue"], /key=value/);
		refused(["api", ep, "--", "-X", "POST"], /`--`/);
	});
});

describe("glab account reads", () => {
	it("allows auth status and version, never --show-token", () => {
		allowed(["auth", "status", "--hostname", "git.eon-cds.de"]);
		allowed(["version"]);
		allowed(["--version"]);
		refused(["auth", "status", "-t"], /unknown flag -t/);
		refused(["auth", "status", "--show-token"], /unknown flag --show-token/);
	});
});

describe("glab-guard child environment", () => {
	it("drops caller tokens, hosts and config dirs, and pins the real config folder", () => {
		const env = childEnv({ GITLAB_TOKEN: "x", GLAB_CONFIG_DIR: "/tmp/fake", GITLAB_HOST: "evil", HTTPS_PROXY: "http://p", LANG: "de_DE.UTF-8" }, "/Users/u");
		expect(env.GITLAB_TOKEN).toBeUndefined();
		expect(env.GITLAB_HOST).toBeUndefined();
		expect(env.HTTPS_PROXY).toBeUndefined();
		expect(env.GLAB_CONFIG_DIR).toBe("/Users/u/.config/glab-cli");
		expect(env.HOME).toBe("/Users/u");
		expect(env.LANG).toBe("de_DE.UTF-8");
		expect(env.NO_PROMPT).toBe("1");
	});
});

describe("glab-guard launcher", () => {
	it("refuses when the checker crashes before a verdict", () => {
		for (const [name, source] of Object.entries(CRASHING_CLIS)) {
			const run = runLauncherWithCli(guardPath, "glab", source, ["version"]);
			expect(run.status, name).toBe(126);
			expect(run.stderr, name).toMatch(/^glab refused: checker crashed/);
		}
	});

	it("passes the real tool's exit code through after a verdict", () => {
		const run = runLauncherWithCli(guardPath, "glab", DECIDED_EXIT_1, ["version"]);
		expect(run.status).toBe(1);
		expect(run.stderr).toBe("");
	});

	it("the real checker refuses a write before it looks for glab", () => {
		const cli = path.join(repoRoot, ".pi/security/glab-guard-cli.ts");
		const run = spawnSync(process.execPath, [cli, "--", "mr", "merge", "1", "-R", "a/b"], { encoding: "utf8", timeout: 20_000, env: { PATH: "", HOME: process.env.HOME ?? "" } });
		expect(run.status).toBe(126);
		expect(run.stderr).toMatch(/^glab refused: `glab mr merge` is not on the read-only allow-list/);
	});
});
