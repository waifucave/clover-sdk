// Deliberately messy transcripts complement history-life's live engine and
// disk runs. Every step is sent through all ten real serializers. No timers,
// credentials, models or sockets; the transport returns a fixture response.
import { test, expect } from "bun:test";
import { createHistoryRenderer, createRegistry, withinImageBudget, imageBudgetFor } from "@waifucave/clover-provider-runtime";
import { fixtureCatalog } from "@waifucave/clover-provider-runtime/testing";
import { buildRequestMessages } from "../context/request-layout.ts";
import { selectRetention } from "../compaction/retention.ts";
import { rebuildProviderHistory, type DialectEntry } from "../store/resume.ts";
import type { ContentBlock, ProviderMessage } from "../engine.ts";
import { checked, providerIds, wireNames, wires } from "./history-check.test-support.ts";

const seed = Number(process.env.CLOVER_HISTORY_SEED ?? 0xdec2601);
const steps = process.env.CLOVER_HISTORY_LONG === "1" ? 3000 : 300;
const renderer = createHistoryRenderer(createRegistry(fixtureCatalog([], [])));
const kinds = ["picture-failure", "cut", "twice", "silent", "queued", "stop", "compact", "reopen", "switch", "parallel", "plain"] as const;
const user = (content: string): ProviderMessage => ({ role: "user", content });

test("rough day on every wire, seed " + seed + ", " + steps + " steps", async () => {
  console.info("conversation seed", seed, "steps", steps);
  let state = seed;
  const draw = (n: number) => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) % n);
  const seen = new Set<string>();
  let messages: ProviderMessage[] = [user("start")], source = wireNames[0]!, requests = 0;
  for (let step = 0; step < steps; step++) {
    const kind = step < kinds.length ? kinds[step]! : kinds[draw(kinds.length)]!;
    seen.add(kind);
    const prompt = "question-" + step + "!";
    if (kind === "compact") {
      const plan = selectRetention(messages, { pairs: 1 + draw(3) });
      if (plan.foldable) messages = [user("summary-" + step), ...plan.retained];
    }
    if (kind === "reopen") {
      const entries: DialectEntry[] = messages.map((m, n) => {
        const role = m.role === "assistant" ? "assistant" : "user";
        return { type: role, uuid: String(n), parentUuid: n ? String(n - 1) : null, message: { role, content: m.content } };
      });
      messages = rebuildProviderHistory(JSON.parse(JSON.stringify(entries))).messages;
    }
    if (kind === "switch") source = wireNames[(wireNames.indexOf(source) + 1 + draw(wireNames.length - 1)) % wireNames.length]!;
    messages.push(user(prompt));
    const origin = { family: wires[source].family, providerId: providerIds[source], modelKey: providerIds[source] + "/fixture" };
    if (kind === "stop") messages.push({ role: "assistant", origin, content: draw(2) ? "partial" : [] }, user("continue"));
    else if (!["compact", "reopen", "plain", "switch"].includes(kind)) {
      const ids = Array.from({ length: kind === "parallel" || kind === "cut" ? 2 + draw(4) : 1 }, (_, n) => "call_" + (step % 17) + "_" + n);
      for (const id of ids) {
        messages.push({ role: "assistant", origin, content: [{ type: "tool_use", id, name: "Read", input: { n: draw(50) } }] });
      }
      if (kind === "queued") messages.push(user("while-running-" + step));
      for (const id of ids.reverse()) {
        if (kind === "silent" || (kind === "cut" && id.endsWith("_0"))) continue;
        const content: ContentBlock[] = [{ type: "text", text: draw(2) ? "out" : "" }];
        if (kind === "picture-failure" || draw(3) === 0) content.push({ type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } });
        const reply: ProviderMessage = { role: "tool", content: [{ type: "tool_result", tool_use_id: id, content, is_error: kind === "picture-failure" }] };
        messages.push(reply);
        if (kind === "twice") messages.push(structuredClone(reply));
      }
      if (kind === "silent" || kind === "cut") messages.push(user("stopped"));
    }
    const original = JSON.stringify(messages);
    const outbound = buildRequestMessages(messages);
    for (const w of wireNames) {
      try {
        const target = { providerId: providerIds[w], modelKey: providerIds[w] + "/fixture", family: wires[w].family, readableState: "none" as const };
        const rendered = renderer.render(outbound, new Map(), target);
        const body = await checked(w, { model: "fixture", messages: withinImageBudget(rendered, imageBudgetFor(target)) });
        const serialized = JSON.stringify(body);
        expect(serialized).toContain(prompt);
        if (kind === "queued") expect(serialized).toContain("while-running-" + step);
        if (kind === "picture-failure") expect(serialized).toContain("AQID");
        requests++;
      } catch (cause) {
        throw new Error("seed " + seed + ", step " + step + " " + kind + ", " + w, { cause });
      }
    }
    expect(JSON.stringify(messages)).toBe(original);
    messages.push({ role: "assistant", content: "answer-" + step, origin });
  }
  expect(requests).toBe(steps * wireNames.length);
  expect(seen.size).toBe(kinds.length);
}, 60_000);
