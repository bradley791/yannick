import { afterEach, describe, expect, test } from "bun:test";
import {
  cmuxDriver,
  manualDriver,
  terminal,
  useTerminal,
  type TerminalDriver,
  type TerminalWindow,
} from "./terminal.ts";

/**
 * The terminal is the one integration that is not the same for everyone: Graphite,
 * GitHub, Linear and Claude Code's session files are what this tool is *about*,
 * while cmux is one multiplexer among several.
 *
 * So the contract is what is tested here, not cmux.
 */
afterEach(() => useTerminal(null));

const DRIVERS: [string, TerminalDriver][] = [
  ["cmux", cmuxDriver],
  ["manual", manualDriver],
];

describe("every driver answers the same six questions", () => {
  for (const [name, driver] of DRIVERS) {
    test(`${name} implements the whole interface`, () => {
      expect(driver.name).toBe(name);
      for (const method of ["available", "windows", "windowFor", "focus", "open", "send", "screen"]) {
        expect(typeof (driver as unknown as Record<string, unknown>)[method]).toBe("function");
      }
    });
  }
});

describe("no multiplexer is a supported setup, not a crash", () => {
  test("the manual driver reports no windows rather than failing", async () => {
    expect(await manualDriver.available()).toBe(true);
    expect(await manualDriver.windows()).toEqual([]);
    expect(manualDriver.windowFor("/Users/x/source/repo", [])).toBeNull();
  });

  test("and refuses each action with a reason, never an exception", async () => {
    for (const result of [
      await manualDriver.focus("workspace:1"),
      await manualDriver.open({ cwd: "/tmp" }),
      await manualDriver.send("workspace:1", "hello"),
    ]) {
      expect(result.ok).toBe(false);
      expect(result.error).toBeTruthy();
    }
    // Nothing to read means "do not type here", which is the safe answer.
    expect(await manualDriver.screen("workspace:1")).toBeNull();
  });
});

describe("the driver is chosen once", () => {
  test("an override wins over probing", async () => {
    process.env.YANNICK_TERMINAL = "manual";
    useTerminal(null);
    expect((await terminal()).name).toBe("manual");
    delete process.env.YANNICK_TERMINAL;
  });

  test("an unknown name falls back to probing rather than breaking", async () => {
    process.env.YANNICK_TERMINAL = "screen";
    useTerminal(null);
    expect(["cmux", "manual"]).toContain((await terminal()).name);
    delete process.env.YANNICK_TERMINAL;
  });

  test("a stub driver can stand in for the real one", async () => {
    // What a tmux driver would do to get itself tested.
    const opened: string[] = [];
    const stub: TerminalDriver = {
      ...manualDriver,
      name: "stub",
      open: async ({ command }) => {
        opened.push(command ?? "");
        return { ok: true };
      },
      windows: async (): Promise<TerminalWindow[]> => [
        { ref: "%1", title: "ABC-1197", directory: "/Users/x/source/repo" },
      ],
    };
    useTerminal(stub);

    const term = await terminal();
    expect(term.name).toBe("stub");
    expect(await term.open({ cwd: "/tmp", command: "claude" })).toEqual({ ok: true });
    expect(opened).toEqual(["claude"]);
    expect((await term.windows())[0]!.title).toBe("ABC-1197");
  });
});
