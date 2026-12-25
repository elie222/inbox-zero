import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import * as p from "@clack/prompts";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { parseEnvFile } from "./utils";

const { note: originalNote } =
  await vi.importActual<typeof p>("@clack/prompts");

vi.mock("@clack/prompts", async (importOriginal) => {
  const prompts = await importOriginal<typeof p>();
  return {
    ...prompts,
    intro: vi.fn(),
    outro: vi.fn(),
    note: vi.fn(),
    select: vi.fn(),
    multiselect: vi.fn(async () => ["microsoft"]),
    group: vi.fn(async () => ({
      clientId: "fixture-client-id",
      clientSecret: "fixture-client-secret",
      tenantId: "common",
    })),
    log: { warn: vi.fn(), error: vi.fn() },
    spinner: () => ({ start: vi.fn(), stop: vi.fn() }),
  };
});

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  homedir: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: vi.fn(() => ({ status: 0 })),
}));

vi.mock("./setup-ports", () => ({
  isInteractive: () => true,
  resolveSetupPorts: async () => ({
    webPort: "3001",
    postgresPort: "5432",
    redisPort: "6380",
    redisHttpPort: "8079",
  }),
}));

vi.mock("./llm", () => ({
  LLM_PROVIDER_OPTIONS: [{ value: "ollama", label: "Ollama" }],
  promptLlmCredentials: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.doUnmock("commander");
});

it.each([
  ["development", "", "external", false],
  ["production", "", "external", false],
  ["development", "staging", "external", false],
  ["production", "staging", "external", false],
  ["production", "staging", "docker", false],
  ["production", "staging", "external", true],
])("prints usable host commands for %s (config=%s, infra=%s, standalone=%s)", async (mode, config, infra, standalone) => {
  const cwd = mkdtempSync(join(tmpdir(), "inbox-zero-setup-"));
  const webDir = join(cwd, "apps/web");
  const template = new URL("../../../apps/web/.env.example", import.meta.url);
  const envName = config ? `.env.${config}` : ".env";
  const argv = process.argv;
  const terminal = Object.assign(new PassThrough(), {
    columns: 80,
    isTTY: true,
  });
  let rendered = "";
  terminal.on("data", (chunk: Buffer) => {
    rendered += chunk.toString();
  });

  try {
    if (standalone) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(readFileSync(template))),
      );
    } else {
      mkdirSync(webDir, { recursive: true });
      copyFileSync(template, join(webDir, ".env.example"));
    }

    vi.resetModules();
    vi.clearAllMocks();
    vi.doMock("commander", () => ({ program: new Command() }));
    vi.mocked(homedir).mockReturnValue(cwd);
    vi.mocked(p.note).mockImplementation((message, title) => {
      if (title === "Next Steps") {
        originalNote(message, title, { output: terminal });
      }
    });
    vi.mocked(p.select)
      .mockResolvedValueOnce("custom")
      .mockResolvedValueOnce(mode)
      .mockResolvedValueOnce(infra);
    if (infra === "docker") vi.mocked(p.select).mockResolvedValueOnce("no");
    vi.mocked(p.select).mockResolvedValueOnce("ollama");
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    process.argv = [process.execPath, "inbox-zero", "setup"];
    if (config) process.argv.push("--name", config);

    // Load main after resetting modules and registering this case's mocks.
    await import("./main");
    await vi.waitFor(() => {
      expect(p.outro).toHaveBeenCalled();
    });

    const envDir = standalone ? join(cwd, ".inbox-zero") : webDir;
    const env = parseEnvFile(readFileSync(join(envDir, envName), "utf8"));
    expect(env.NEXT_PUBLIC_BASE_URL).toBe("http://localhost:3001");
    expect(rendered).toContain("http://localhost:3001");

    const lines = rendered.split("\n").map((line) =>
      stripVTControlCharacters(line)
        .replace(/^[│|]|[│|]$/g, "")
        .trim(),
    );
    const commands = lines.filter(
      (line) => line.startsWith("pnpm ") && line !== "pnpm install",
    );
    const continuation = process.platform === "win32" ? "`" : "\\";
    const withConfig = config
      ? `pnpm exec dotenv run -q --override -f ${envName} -- ${continuation}\n`
      : "";
    expect(commands.join("\n")).toBe(
      (mode === "development"
        ? [
            `${withConfig}pnpm prisma migrate dev`,
            `${withConfig}pnpm dev --port 3001`,
          ]
        : [`${withConfig}pnpm build`, `${withConfig}pnpm start --port 3001`]
      ).join("\n"),
    );

    expect(lines).toContain("cd apps/web");

    if (infra === "docker") {
      const composeLine = lines.findIndex((line) =>
        line.startsWith("docker compose "),
      );
      expect(lines.slice(composeLine, composeLine + 2)).toEqual([
        `docker compose --env-file ${envName} up -d ${continuation}`,
        "db redis serverless-redis-http",
      ]);
    } else {
      const warnings = vi.mocked(p.log.warn).mock.calls.flat().join("\n");
      expect(warnings).toContain(envName);
      expect(warnings).toContain("DATABASE_URL");
      expect(warnings).toContain("DIRECT_URL");
      expect(warnings).toContain("REDIS_HTTP_URL");
      expect(warnings).toContain("REDIS_HTTP_TOKEN");
    }

    if (standalone) {
      expect(rendered).toContain(
        "git clone https://github.com/elie222/inbox-zero.git",
      );
      expect(rendered).toContain(`apps/web/${envName}`);
      expect(rendered).toContain("pnpm install");
    }
  } finally {
    process.argv = argv;
    rmSync(cwd, { recursive: true, force: true });
  }
});
