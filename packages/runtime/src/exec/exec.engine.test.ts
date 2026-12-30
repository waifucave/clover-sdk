// The `exec` script tool through the REAL engine: a scripted model, the engine's own tool executors, and the script
// worker in-process. Rows are plain: what works, and what is refused.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataMessages, hookRequest, makeDir, permissionRequest, runExec } from "./exec.test-support.ts";
import { dropExecSessionState } from "./session-state.ts";
import { EXEC_OUTPUT_MEMORY_CHARS } from "./bounds.ts";

let dir: string;
let cleanup: () => void;
beforeEach(() => {
  ({ dir, cleanup } = makeDir());
  dropExecSessionState("s-exec");
});
afterEach(() => cleanup());

describe("exec: what comes back", () => {
  test("a chain of three nested calls returns only the printed line", async () => {
    const code = [
      'await tools.write_file({path: "a.txt", content: "alpha"});',
      'const read = await tools.read_file({path: "a.txt"});',
      'const r = await tools.exec_command({cmd: "cat a.txt"});',
      'text(`printed: ${r.output.trim()} ${r.exit_code} ${read.includes("alpha")}`);',
    ].join("\n");
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code } }] });
    expect(run.resultText(1)).toBe("printed: alpha 0 true");
    expect(run.resultIsError(1)).toBe(false);
  });

  test("a one-line script prints its value (read, edit and command in their shortest forms)", async () => {
    writeFileSync(join(dir, "n.txt"), "one\n");
    const run = await runExec({
      cwd: dir,
      rounds: [
        { exec: { code: 'await tools.read_file({path: "n.txt"})' } },
        { exec: { code: 'await tools.edit_file({path: "n.txt", old: "one", new: "two"})' } },
        { exec: { code: 'await tools.exec_command({cmd: "cat n.txt"})' } },
      ],
    });
    expect(run.resultText(1)).toContain("one");
    expect(run.resultIsError(2)).toBe(false);
    expect(readFileSync(join(dir, "n.txt"), "utf8")).toBe("two\n");
    const shell = JSON.parse(run.resultText(3)) as { output: string; exit_code: number; wall_time_seconds: number };
    expect(shell).toMatchObject({ output: "two\n", exit_code: 0 });
    expect(typeof shell.wall_time_seconds).toBe("number");
  });

  test("exec_command resolves to an object: exit 3 prints 3", async () => {
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code: 'const r = await tools.exec_command({cmd: "exit 3"}); text(r.exit_code)' } }] });
    expect(run.resultText(1)).toBe("3");
  });

  test("a non-zero exit code is an ordinary result, not a throw", async () => {
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code: 'const r = await tools.exec_command({cmd: "exit 3"}); text("exit", r.exit_code)' } }] });
    expect(run.resultText(1)).toBe("exit 3");
  });

  test("texts beside the code are read by name", async () => {
    const body = 'const msg = "Say \\"hi\\"\\n";';
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code: 'await tools.write_file({path: "g.js", content: texts.body}); text("ok")', texts: { body } } }] });
    expect(run.resultText(1)).toBe("ok");
    expect(readFileSync(join(dir, "g.js"), "utf8")).toBe(body);
  });

  test("a failed nested call throws its tool's own text, and an uncaught one ends the script listing what completed", async () => {
    const code = ['await tools.write_file({path: "x.txt", content: "x"});', 'text("before");', 'await tools.read_file({path: "missing.txt"});', 'text("never");'].join("\n");
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code } }] });
    const out = run.resultText(1);
    expect(run.resultIsError(1)).toBe(true);
    expect(out.startsWith("before\nScript error: ")).toBe(true);
    expect(out).toContain("Completed calls: #1 write_file");
    expect(out).toContain("Not completed: #2 read_file (failed)");
    expect(out).not.toContain("never");
    expect(existsSync(join(dir, "x.txt"))).toBe(true);
  });

  test("a call the script did not await and that failed is named, with its error; one that worked is not", async () => {
    const failed = 'tools.write_file({path: "y.txt", content: "y"}); tools.edit_file({path: "missing.txt", old: "a", new: "b"}); tools.nope({}); text("end");';
    const worked = 'tools.write_file({path: "z.txt", content: "z"}); text("end");';
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code: failed } }, { exec: { code: worked } }] });
    const lines = run.resultText(1).split("\n");
    expect(lines[0]).toBe("end");
    expect(lines[1]).toStartWith("edit_file was called without await and failed: Error: ");
    expect(lines[1]).toContain("missing.txt");
    expect(lines[2]).toBe('nope was called without await and failed: no tool named "nope" in this script (ALL_TOOLS lists them)');
    expect(lines).toHaveLength(3);
    expect(readFileSync(join(dir, "y.txt"), "utf8")).toBe("y");
    expect(run.resultText(2)).toBe("end");
  });

  test("a call the script did not await and that failed before the script ended is named too; one whose failure it handled is not", async () => {
    const lost = 'tools.edit_file({path: "missing.txt", old: "a", new: "b"}); await tools.write_file({path: "y.txt", content: "y"}); await new Promise((r) => setTimeout(r, 100)); text("end");';
    const handled = 'tools.nope({}).catch(() => text("caught")); const all = await Promise.allSettled([tools.nope({})]); try { await tools.nope({}) } catch {} text(all[0].status);';
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code: lost } }, { exec: { code: handled } }] });
    const lines = run.resultText(1).split("\n");
    expect(lines[0]).toBe("end");
    expect(lines[1]).toStartWith("edit_file was called without await and failed: Error: ");
    expect(lines).toHaveLength(2);
    expect(run.resultText(2)).toBe("caught\nrejected");
  });

  test("a call that lost a race and then failed is said to have failed, not to have been called without await", async () => {
    const raced = 'const slow = tools.edit_file({path: "missing.txt", old: "a", new: "b"}); await Promise.race([slow, Promise.resolve(1)]); text("end");';
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code: raced } }] });
    expect(run.resultText(1)).toStartWith("end\nedit_file failed after the script had ended: Error: ");
    expect(run.resultText(1)).not.toContain("without await");
  });

  test("a script that prints nothing says so; an empty file and a search with no match are empty strings inside a script", async () => {
    await Bun.write(join(dir, "empty.txt"), "");
    const code = 'text(JSON.stringify([await tools.read_file({path: "empty.txt"}), await tools.find_files({pattern: "*.none"})]))';
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code: "const quiet = 1;" } }, { exec: { code } }] });
    expect(run.resultText(1)).toBe("(no output)");
    expect(run.resultText(2)).toBe('["",""]');
  });

  test("yield_control and generatedImage throw one plain line", async () => {
    const run = await runExec({
      cwd: dir,
      rounds: [{ exec: { code: 'try { yield_control() } catch (e) { text(e.message) }\ntry { generatedImage() } catch (e) { text(e.message) }' } }],
    });
    expect(run.resultText(1)).toBe("MOSS scripts run to the end; put long work in a background command\ngeneratedImage is not available in MOSS");
  });

  test("ALL_TOOLS lists the callable tools and describe_tool gives a shape; exec and the agent tools are not among them", async () => {
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code: 'const names = ALL_TOOLS.map((t) => t.name); text(names.includes("exec_command"), names.includes("exec"), names.includes("agent"), JSON.stringify((await describe_tool("edit_file")).input_schema.required))' } }] });
    expect(run.resultText(1)).toBe('true false false ["path","old","new"]');
  });

  test("an output over the cap goes to a file, with its path, head and tail", async () => {
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code: 'text("H" + "x".repeat(5000) + "T")', max_output: 1000 } }] });
    const out = run.resultText(1);
    const path = /the whole output is in (\S+)\]/.exec(out)?.[1];
    expect(path).toBeDefined();
    expect(readFileSync(path!, "utf8")).toBe("H" + "x".repeat(5000) + "T");
    expect(out).toContain("\nH");
    expect(out.endsWith("T")).toBe(true);
  });
});

describe("exec: output memory", () => {
  test("a script that prints without end stays inside the memory bound: the output goes to its file, and the script ends at its limit", async () => {
    // Ends by itself well after its 1.5 s limit (an in-process test worker cannot be killed mid-loop).
    const code = 'for (let i = 0; i < 400; i++) { text("y".repeat(20000)); await new Promise((r) => setTimeout(r, 10)); }';
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code, timeout: 1500 } }], timeoutMs: 30_000 });
    const out = run.resultText(1);
    expect(out).toContain("Script stopped at its time limit");
    const path = /the whole output is in (\S+)\]/.exec(out)?.[1];
    expect(path).toBeDefined();
    expect(readFileSync(path!, "utf8").length).toBeGreaterThan(EXEC_OUTPUT_MEMORY_CHARS);
    expect(out.length).toBeLessThan(10_000);
  });
});

describe("exec: the same door", () => {
  test("nested frames carry the exec call as parent_tool_use_id and today's tool identity", async () => {
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code: 'await tools.write_file({path: "p.txt", content: "p"})' } }] });
    const nested = dataMessages(run.frames).filter((m) => m.parent_tool_use_id === "exec_1");
    const uses = nested.filter((m) => m.type === "assistant").flatMap((m) => (m.message as { content: Array<{ name: string; id: string; input: unknown }> }).content);
    expect(uses).toEqual([{ type: "tool_use", id: "exec_1__n1", name: "Write", input: { file_path: "p.txt", content: "p" } } as never]);
    const results = nested.filter((m) => m.type === "user");
    expect(results).toHaveLength(1);
  });

  test("a command that carries a field its tool does not declare is refused by name and does not run", async () => {
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code: 'try { await tools.exec_command({cmd: "touch ran.txt", computer: "studio"}) } catch (e) { text(e.message) }' } }] });
    expect(run.resultText(1)).toBe('exec_command: unknown argument "computer" (describe_tool("exec_command") shows its input)');
    expect(existsSync(join(dir, "ran.txt"))).toBe(false);
    expect(dataMessages(run.frames).filter((m) => m.parent_tool_use_id === "exec_1")).toEqual([]);
  });

  test("a hook sees the nested call under today's tool name", async () => {
    const seen: Array<{ toolUseID?: string; toolName?: string }> = [];
    await runExec({
      cwd: dir,
      hooks: { PreToolUse: [{ hookCount: 1, source: "sdk", matcher: "Write" }] },
      rounds: [{ exec: { code: 'await tools.write_file({path: "h.txt", content: "h"})' } }],
      onFrame: (f, host) => {
        const req = hookRequest(f);
        if (req === undefined || req.event !== "PreToolUse") return;
        seen.push({ ...(req.toolUseID !== undefined ? { toolUseID: req.toolUseID } : {}), ...(req.toolName !== undefined ? { toolName: req.toolName } : {}) });
        host.answer(req.requestId, { hookSpecificOutput: { hookEventName: "PreToolUse" } });
      },
    });
    expect(seen.map((s) => s.toolUseID)).toEqual(["exec_1__n1"]);
    expect(existsSync(join(dir, "h.txt"))).toBe(true);
  });

  test("a nested call that needs a card raises it, and its denial rejects with the direct call's own text", async () => {
    const deny = { behavior: "deny", message: "not this one" };
    const cards: Array<{ toolUseID?: string; toolName?: string }> = [];
    const answerCards = (f: Parameters<NonNullable<Parameters<typeof runExec>[0]["onFrame"]>>[0], host: Parameters<NonNullable<Parameters<typeof runExec>[0]["onFrame"]>>[1]) => {
      const card = permissionRequest(f);
      if (card === undefined) return;
      cards.push(card);
      host.answer(card.requestId, deny);
    };
    const direct = await runExec({ cwd: dir, execTool: false, permissionMode: "default", rounds: [{ call: { name: "Write", input: { file_path: join(dir, "c.txt"), content: "c" } } }], onFrame: answerCards });
    const nested = await runExec({
      cwd: dir,
      permissionMode: "default",
      rounds: [{ exec: { code: `try { await tools.write_file({path: ${JSON.stringify(join(dir, "c.txt"))}, content: "c"}) } catch (e) { text(e.message) }` } }],
      onFrame: answerCards,
    });
    expect(cards.map((c) => c.toolUseID)).toEqual(["call_1", "exec_1__n1"]);
    expect(nested.resultText(1)).toBe(direct.resultText(1));
    expect(existsSync(join(dir, "c.txt"))).toBe(false);
  });

  test("the clock does not run while a card waits for the person", async () => {
    const run = await runExec({
      cwd: dir,
      permissionMode: "default",
      rounds: [{ exec: { code: `await tools.write_file({path: ${JSON.stringify(join(dir, "w.txt"))}, content: "w"}); text("written")`, timeout: 300 } }],
      onFrame: (f, host) => {
        const card = permissionRequest(f);
        if (card !== undefined) setTimeout(() => host.answer(card.requestId, { behavior: "allow" }), 900);
      },
    });
    expect(run.resultText(1)).toBe("written");
  });

  test("the clock does not run while the host reports a card of its own for one of the script's calls", async () => {
    const script = (timeout: number) => ({ exec: { code: 'await tools.write_file({path: "host.txt", content: "h"}); text("written")', timeout } });
    const withCard = (report: boolean): NonNullable<Parameters<typeof runExec>[0]["onFrame"]> => (f, host) => {
      const req = hookRequest(f);
      if (req === undefined) return;
      // The host answers its hook only after a while, as when the person has a card of the host's to answer.
      if (report) host.send("exec_card", { tool_use_id: req.toolUseID, open: true });
      setTimeout(() => {
        if (report) host.send("exec_card", { tool_use_id: req.toolUseID, open: false });
        host.answer(req.requestId, { hookSpecificOutput: { hookEventName: "PreToolUse" } });
      }, 900);
    };
    const hooks = { PreToolUse: [{ hookCount: 1, source: "sdk" as const, matcher: "Write" }] };
    expect((await runExec({ cwd: dir, hooks, rounds: [script(300)], onFrame: withCard(true) })).resultText(1)).toBe("written");
    expect((await runExec({ cwd: dir, hooks, rounds: [script(300)], onFrame: withCard(false) })).resultText(1)).toContain("time limit");
  });

  test("a deny rule on the shell refuses tools.exec_command with the direct call's text", async () => {
    const direct = await runExec({ cwd: dir, execTool: false, disallowedTools: ["Bash(touch:*)"], rounds: [{ call: { name: "Bash", input: { command: "touch d.txt" } } }] });
    const nested = await runExec({ cwd: dir, disallowedTools: ["Bash(touch:*)"], rounds: [{ exec: { code: 'try { await tools.exec_command({cmd: "touch d.txt"}) } catch (e) { text(e.message) }' } }] });
    expect(direct.resultIsError(1)).toBe(true);
    expect(nested.resultText(1)).toBe(direct.resultText(1));
    expect(existsSync(join(dir, "d.txt"))).toBe(false);
  });

  test("an allow rule saved for the shell applies to tools.exec_command: no card", async () => {
    const cards: string[] = [];
    const run = await runExec({
      cwd: dir,
      permissionMode: "default",
      allowedTools: ["Bash(touch:*)"],
      rounds: [{ exec: { code: 'const r = await tools.exec_command({cmd: "touch e.txt"}); text(r.exit_code)' } }],
      onFrame: (f, host) => {
        const card = permissionRequest(f);
        if (card === undefined) return;
        cards.push(card.toolUseID ?? "");
        host.answer(card.requestId, { behavior: "deny", message: "no" });
      },
    });
    expect(cards).toEqual([]);
    expect(run.resultText(1)).toBe("0");
    expect(existsSync(join(dir, "e.txt"))).toBe(true);
  });
});

describe("exec: time limit, background, parallel", () => {
  test("at its limit no new call starts, the call in flight finishes, store writes are dropped, and the result lists the calls", async () => {
    const code = [
      'await tools.write_file({path: "a.txt", content: "a"});',
      'await store("k", 1);',
      'await Promise.all([tools.exec_command({cmd: "sleep 0.8; echo done > slow.txt"}), tools.write_file({path: "b.txt", content: "b"})]);',
      'text("never");',
    ].join("\n");
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code, timeout: 300 } }, { exec: { code: 'text(JSON.stringify(await load("k")))' } }] });
    const out = run.resultText(1);
    expect(out).toContain("Script stopped at its time limit");
    expect(out).toContain("Completed calls: #1 write_file, #2 exec_command");
    expect(out).toContain("Not completed: #3 write_file (did not run)");
    expect(out).not.toContain("never");
    expect(readFileSync(join(dir, "slow.txt"), "utf8")).toBe("done\n");
    expect(existsSync(join(dir, "b.txt"))).toBe(false);
    expect(run.resultText(2)).toBe("undefined");
  });

  test("two commands on one computer run together", async () => {
    // Each waits for the other's file: run one at a time, the first would wait out its own 5 s timeout.
    const a = "touch a.flag; i=0; while [ ! -f b.flag ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done; test -f b.flag";
    const b = "touch b.flag; i=0; while [ ! -f a.flag ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done; test -f a.flag";
    const code = `const [x, y] = await Promise.all([tools.exec_command({cmd: ${JSON.stringify(a)}}), tools.exec_command({cmd: ${JSON.stringify(b)}})]); text(x.exit_code, y.exit_code)`;
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code, timeout: 60_000 } }] });
    expect(run.resultText(1)).toBe("0 0");
  });

  test("a background command returns its task id at once, the script returns, and its end arrives as a notification", async () => {
    let taskId: string | undefined;
    const run = await runExec({
      cwd: dir,
      rounds: [{ exec: { code: 'const r = await tools.exec_command({cmd: "sleep 0.3; echo bg", run_in_background: true}); text(r.task_id)' } }],
      until: (frames) =>
        taskId !== undefined &&
        dataMessages(frames).some((m) => m.type === "system" && m.subtype === "task_notification" && m.task_id === taskId),
      onFrame: (f) => {
        const msg = (f as { message?: { type?: string; message?: { content?: Array<{ type?: string; tool_use_id?: string; content?: unknown }> } } }).message;
        const block = msg?.message?.content?.find((b) => b.tool_use_id === "exec_1");
        if (block !== undefined && typeof block.content === "string") taskId = block.content.trim();
      },
    });
    expect(taskId).toBeDefined();
    expect(run.resultText(1)).toBe(taskId!);
    expect(dataMessages(run.frames).some((m) => m.type === "system" && m.subtype === "task_notification" && m.task_id === taskId)).toBe(true);
  });
});

describe("exec: store, notify, pictures and sound", () => {
  test("store and load keep JSON values between scripts of a session", async () => {
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code: 'await store("plan", {step: 2})' } }, { exec: { code: '(await load("plan")).step' } }] });
    expect(run.resultText(2)).toBe("2");
  });

  test("a value over the cap is refused, naming the cap", async () => {
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code: 'try { await store("big", "x".repeat(1100000)) } catch (e) { text(e.message) }' } }] });
    expect(run.resultText(1)).toContain("at most 1048576 bytes (1 MiB)");
  });

  test("a new engine (a restart) starts with nothing stored", async () => {
    await runExec({ cwd: dir, rounds: [{ exec: { code: 'await store("k", "v")' } }] });
    const after = await runExec({ cwd: dir, rounds: [{ exec: { code: 'text(String(await load("k")))' } }] });
    expect(after.resultText(1)).toBe("undefined");
  });

  test("notify: the person sees the line before the script ends; the model gets it in order", async () => {
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code: 'text("one"); notify("halfway"); await tools.write_file({path: "n.txt", content: "n"}); text("two")' } }] });
    expect(run.resultText(1)).toBe("one\nhalfway\ntwo");
    const messages = dataMessages(run.frames);
    const noticeAt = messages.findIndex((m) => m.type === "system" && m.subtype === "exec_notify" && m.text === "halfway" && m.tool_use_id === "exec_1");
    const resultAt = messages.findIndex((m) => m.type === "user" && m.parent_tool_use_id === undefined && JSON.stringify(m).includes('"tool_use_id":"exec_1"'));
    expect(noticeAt).toBeGreaterThanOrEqual(0);
    expect(noticeAt).toBeLessThan(resultAt);
  });

  test("on a model that takes no pictures or sound, image and audio print one line with the path and the script goes on", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64");
    writeFileSync(join(dir, "p.png"), png);
    writeFileSync(join(dir, "s.wav"), "RIFF");
    const run = await runExec({
      cwd: dir,
      description: { readsImages: false },
      rounds: [{ exec: { code: 'await image("p.png"); await audio("s.wav"); text("after")' } }],
    });
    const out = run.resultText(1);
    expect(out).toContain("[image not shown: this model does not take pictures; the file is p.png]");
    expect(out).toContain("[audio not shown: this model does not take sound; the file is s.wav]");
    expect(out.endsWith("after")).toBe(true);
  });

  test("on a model that takes pictures, image() hands the picture to the model", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64");
    writeFileSync(join(dir, "p.png"), png);
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code: 'text("look"); await image(await tools.view_image({path: "p.png"}))' } }] });
    const content = run.resultContent(1) as Array<{ type: string }>;
    expect(content.map((b) => b.type)).toEqual(["text", "image"]);
  });
});

describe("exec: when it is offered", () => {
  const names = (run: Awaited<ReturnType<typeof runExec>>): string[] => (run.requests[0]!.tools ?? []).map((t) => t.name).sort();

  test("with the option off exec is not offered; on, it is offered as functions__exec at the top level", async () => {
    const off = await runExec({ cwd: dir, execTool: false, rounds: [] });
    const on = await runExec({ cwd: dir, rounds: [] });
    expect(names(off)).not.toContain("exec");
    expect(names(off)).not.toContain("functions__exec");
    expect(names(on)).toContain("functions__exec");
  });

  test("the manual a session is offered fits its budget and lists the session's other tools", async () => {
    const run = await runExec({ cwd: dir, rounds: [] });
    const manual = run.requests[0]!.tools!.find((t) => t.name === "functions__exec")!.description;
    console.log(`exec manual as offered: ${Math.ceil(manual.length / 4)} tokens (chars/4)`);
    expect(Math.ceil(manual.length / 4)).toBeLessThanOrEqual(6000);
    expect(manual).toContain("Other tools in this session:");
    expect(manual).toContain("- web_fetch: ");
  });

  test("the host's manual note is in the manual a session is offered", async () => {
    const note = "In this session every path means the attached computer.";
    const run = await runExec({ cwd: dir, execManualNote: note, rounds: [] });
    const manual = run.requests[0]!.tools!.find((t) => t.name === "functions__exec")!.description;
    expect(manual).toContain(`\n\n${note}\n\n`);
    expect(Math.ceil(manual.length / 4)).toBeLessThanOrEqual(6000);
  });
});

describe("exec: apply_patch, write_stdin, workdir", () => {
  const patch = (...ops: string[]): string => ["*** Begin Patch", ...ops, "*** End Patch"].join("\n");

  test("a patch applies through tools.apply_patch and returns the changed paths", async () => {
    writeFileSync(join(dir, "u.txt"), "one\ntwo\n");
    const body = patch("*** Add File: new.txt", "+fresh", "*** Update File: u.txt", " one", "-two", "+three");
    // One script reads the file and then patches it: a read inside a script counts as a read for the edit rule.
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code: 'await tools.read_file({path: "u.txt"}); const r = await tools.apply_patch(texts.p); text(r.changed.length)', texts: { p: body } } }] });
    expect(run.resultText(1)).toBe("2");
    expect(readFileSync(join(dir, "new.txt"), "utf8")).toBe("fresh\n");
    expect(readFileSync(join(dir, "u.txt"), "utf8")).toBe("one\nthree\n");
  });

  test("a patch on a file never read is applied", async () => {
    writeFileSync(join(dir, "unread.txt"), "one\ntwo\n");
    const body = patch("*** Update File: unread.txt", " one", "-two", "+three");
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code: "const r = await tools.apply_patch(texts.p); text(r.changed.length)", texts: { p: body } } }] });
    expect(run.resultText(1)).toBe("1");
    expect(readFileSync(join(dir, "unread.txt"), "utf8")).toBe("one\nthree\n");
  });

  test("a patch whose context no longer matches writes nothing and names the hunk", async () => {
    writeFileSync(join(dir, "moved.txt"), "one\ntwo\n");
    const body = patch("*** Add File: other.txt", "+o", "*** Update File: moved.txt", " one", "-was", "+three");
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code: "try { await tools.apply_patch(texts.p) } catch (e) { text(e.message) }", texts: { p: body } } }] });
    const message = run.resultText(1);
    expect(message).toContain("does not apply");
    expect(message).toMatch(/chunk 1 of "[^"]*moved\.txt"/);
    expect(message).toContain("Nothing was changed");
    expect(readFileSync(join(dir, "moved.txt"), "utf8")).toBe("one\ntwo\n");
    expect(existsSync(join(dir, "other.txt"))).toBe(false);
  });

  test("a patch with one path refused by a rule writes nothing, and the refusal reaches the script", async () => {
    const body = patch("*** Add File: a.txt", "+a", "*** Add File: b.txt", "+b");
    const run = await runExec({
      cwd: dir,
      disallowedTools: ["Edit(**/b.txt)", "Write(**/b.txt)"],
      rounds: [{ exec: { code: "try { await tools.apply_patch(texts.p) } catch (e) { text('refused:', e.message) }", texts: { p: body } } }],
    });
    expect(run.resultText(1).startsWith("refused:")).toBe(true);
    expect(existsSync(join(dir, "a.txt"))).toBe(false);
    expect(existsSync(join(dir, "b.txt"))).toBe(false);
  });

  test("a hook sees one apply_patch call for a patch of several files", async () => {
    const nested: string[] = [];
    const run = await runExec({
      cwd: dir,
      hooks: { PreToolUse: [{ hookCount: 1, source: "sdk" }] },
      rounds: [{ exec: { code: "await tools.apply_patch(texts.p)", texts: { p: patch("*** Add File: x.txt", "+x", "*** Add File: y.txt", "+y") } } }],
      onFrame: (f, host) => {
        const req = hookRequest(f);
        if (req === undefined || req.event !== "PreToolUse") return;
        if (req.toolUseID?.startsWith("exec_1__") === true) nested.push(req.toolUseID);
        host.answer(req.requestId, { hookSpecificOutput: { hookEventName: "PreToolUse" } });
      },
    });
    expect(nested).toEqual(["exec_1__n1"]);
    const uses = dataMessages(run.frames).filter((m) => m.type === "assistant" && m.parent_tool_use_id === "exec_1").flatMap((m) => (m.message as { content: Array<{ name: string }> }).content.map((b) => b.name));
    expect(uses).toEqual(["apply_patch"]);
    expect(existsSync(join(dir, "x.txt")) && existsSync(join(dir, "y.txt"))).toBe(true);
  });

  test("the person's event for a patch carries each file's diff", async () => {
    writeFileSync(join(dir, "d.txt"), "keep\nold\n");
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code: 'await tools.read_file({path: "d.txt"}); await tools.apply_patch(texts.p)', texts: { p: patch("*** Update File: d.txt", " keep", "-old", "+new") } } }] });
    const result = dataMessages(run.frames).filter((m) => m.type === "user" && m.parent_tool_use_id === "exec_1")[1];
    const content = (result!.message as { content: Array<{ content: unknown }> }).content[0]!.content;
    const parsed = JSON.parse(typeof content === "string" ? content : (content as Array<{ text: string }>)[0]!.text) as { files: Array<{ path: string; diff: unknown[] }> };
    expect(parsed.files).toHaveLength(1);
    expect(parsed.files[0]!.path.endsWith("d.txt")).toBe(true);
    expect(parsed.files[0]!.diff.length).toBeGreaterThan(0);
  });

  test("two patches of the same protected file each get their own approval card when review is unavailable", async () => {
    const cards: string[] = [];
    const run = await runExec({
      cwd: dir, permissionMode: "auto",
      classifier: { async classify() { return { verdict: "no_verdict", reasonCode: "timeout" }; } },
      rounds: ["first", "second"].map(text => ({ exec: {
        code: "try { await tools.apply_patch(texts.p) } catch (e) { text(e.message) }",
        texts: { p: patch("*** Add File: package.json", "+" + text) },
      } })),
      onFrame: (f, host) => {
        const card = permissionRequest(f);
        if (!card) return;
        cards.push(card.toolName ?? "");
        host.answer(card.requestId, { behavior: "deny", message: "later" });
      },
    });
    expect(cards).toEqual(["apply_patch", "apply_patch"]);
    expect(run.resultText(1)).toContain("later");
    expect(run.resultText(2)).toContain("later");
    expect(existsSync(join(dir, "package.json"))).toBe(false);
  });

  test("a patch raises ONE card, naming its paths", async () => {
    const cards: Array<{ toolName?: string; input?: Record<string, unknown> }> = [];
    const run = await runExec({
      cwd: dir,
      permissionMode: "default",
      rounds: [{ exec: { code: "await tools.apply_patch(texts.p); text('ok')", texts: { p: patch("*** Add File: a.txt", "+a", "*** Add File: b.txt", "+b") } } }],
      onFrame: (f, host) => {
        const card = permissionRequest(f);
        if (card === undefined) return;
        cards.push({ ...(card.toolName !== undefined ? { toolName: card.toolName } : {}), ...(card.input !== undefined ? { input: card.input } : {}) });
        host.answer(card.requestId, { behavior: "allow" });
      },
    });
    expect(run.resultText(1)).toBe("ok");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.toolName).toBe("apply_patch");
    const paths = (cards[0]!.input as { paths: string[] }).paths;
    expect(paths.map((p) => p.split("/").pop())).toEqual(["a.txt", "b.txt"]);
  });

  test("\"always allow\" on a patch's card saves each path's rule: the next patch on the same paths raises no card", async () => {
    const cards: string[] = [];
    const run = await runExec({
      cwd: dir,
      permissionMode: "default",
      rounds: [
        { exec: { code: "await tools.apply_patch(texts.p); text('one')", texts: { p: patch("*** Add File: first.txt", "+1") } } },
        { exec: { code: "await tools.apply_patch(texts.p); text('two')", texts: { p: patch("*** Add File: first.txt", "+2") } } },
      ],
      onFrame: (f, host) => {
        const card = permissionRequest(f);
        if (card === undefined) return;
        cards.push(card.toolUseID ?? "");
        // What a client's "always allow" sends: the card's own suggestions.
        host.answer(card.requestId, { behavior: "allow", updatedPermissions: card.suggestions ?? [] });
      },
    });
    expect(run.resultText(1)).toBe("one");
    expect(run.resultText(2)).toBe("two");
    expect(cards).toEqual(["exec_1__n1"]);
    expect(readFileSync(join(dir, "first.txt"), "utf8")).toBe("2\n");
  });

  test("\"always allow\" on a path with glob characters saves a rule for that path only", async () => {
    const cards: string[] = [];
    const run = await runExec({
      cwd: dir,
      permissionMode: "default",
      rounds: [
        { exec: { code: "await tools.apply_patch(texts.p); text('one')", texts: { p: patch("*** Add File: x[1]*.txt", "+1") } } },
        { exec: { code: "await tools.apply_patch(texts.p); text('two')", texts: { p: patch("*** Add File: x[1]*.txt", "+2") } } },
        { exec: { code: "await tools.apply_patch(texts.p); text('three')", texts: { p: patch("*** Add File: x1y.txt", "+3") } } },
      ],
      onFrame: (f, host) => {
        const card = permissionRequest(f);
        if (card === undefined) return;
        cards.push(card.toolUseID ?? "");
        host.answer(card.requestId, { behavior: "allow", updatedPermissions: card.suggestions ?? [] });
      },
    });
    expect([run.resultText(1), run.resultText(2), run.resultText(3)]).toEqual(["one", "two", "three"]);
    // The saved rule covers "x[1]*.txt" itself, not "x1y.txt", which its unescaped glob would match.
    expect(cards).toEqual(["exec_1__n1", "exec_3__n1"]);
  });

  test("a block rule on apply_patch refuses it and writes nothing", async () => {
    const run = await runExec({
      cwd: dir,
      disallowedTools: ["apply_patch"],
      rounds: [{ exec: { code: "try { await tools.apply_patch(texts.p) } catch (e) { text(e.message) }", texts: { p: patch("*** Add File: z.txt", "+z") } } }],
    });
    expect(run.resultText(1)).toContain("Denied by permission rule: apply_patch");
    expect(existsSync(join(dir, "z.txt"))).toBe(false);
  });

  test("write_stdin sends input to a background command the script started", async () => {
    const code = [
      'const bg = await tools.exec_command({cmd: "head -n 1", run_in_background: true});',
      'const r = await tools.write_stdin({task_id: bg.task_id, chars: "hello\\n", yield_time_ms: 3000});',
      "text(r.output.trim())",
    ].join("\n");
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code } }] });
    // The command ends inside the turn, so its notification may be folded in after the script's own output.
    expect(run.resultText(1).split("\n")[0]).toBe("hello");
  });

  test("write_stdin with eof ends a background command's input: wc -l given two lines prints 2 and ends", async () => {
    const code = [
      'const bg = await tools.exec_command({cmd: "wc -l", run_in_background: true});',
      'const r = await tools.write_stdin({task_id: bg.task_id, chars: "a\\nb\\n", eof: true, yield_time_ms: 5000});',
      "text(r.output.trim(), r.running)",
    ].join("\n");
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code } }] });
    expect(run.resultText(1).split("\n")[0]).toBe("2 false");
  });

  test("workdir runs one command in a folder without moving the session's folder", async () => {
    mkdirSync(join(dir, "sub"));
    const code = 'const a = await tools.exec_command({cmd: "basename $(pwd)", workdir: "sub"}); const b = await tools.exec_command({cmd: "test -d sub && echo top"}); text(a.output.trim(), b.output.trim())';
    const run = await runExec({ cwd: dir, rounds: [{ exec: { code } }] });
    expect(run.resultText(1)).toBe("sub top");
  });
});
