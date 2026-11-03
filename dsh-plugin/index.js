/**
 * MMTR — DeepSeek Harness (DSH) memory plugin.
 *
 * Exposes the MMTR memory core as agent tools:
 *   mmtr_remember / mmtr_recall / mmtr_status / mmtr_promise / mmtr_settle / mmtr_forget
 *
 * The core is a local SQLite-backed memory store with decay, channel strengths,
 * relation state, promises and an optional LLM extraction pass.
 *
 * Built against DSH 0.1.1 plugin API:
 *   export const name, export function apply(ctx)
 *   ctx.tools.register(defineTool({ name, description, parameters, output, execute }))
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import { MMTR } from "../src/index.ts";

export const name = "mmtr-memory";

const text = (t) => [{ type: "text", text: t }];

export function apply(ctx) {
  const core = MMTR.open({ cwd: process.cwd() });

  ctx.effect?.(() => () => core.close?.(), "mmtr: close core");

  ctx.tools.register(
    defineTool({
      name: "mmtr_remember",
      description:
        "Store one durable fact/event in long-term memory. Use it when the user states something worth keeping: identity, promises, recurring preferences, emotionally significant events.",
      parameters: {
        text: { type: "string", required: true, description: "What to remember, one sentence, first person from the assistant's view or plainly factual." },
        owner: { type: "string", required: false, description: "shared | user | self (default shared)" },
        importance: { type: "number", required: false, description: "0..1, how much this matters (default 0.6)" },
      },
      output: {
        schema: { type: "object", required: true, additionalProperties: true, properties: {} },
        render: (_a, v) => text("记下了：" + (v?.id ?? "")),
      },
      execute: async (args) => {
        const view = await core.remember(String(args.text), {
          owner: (args.owner || "shared"),
          importance: typeof args.importance === "number" ? args.importance : undefined,
        });
        return { id: view.id, gist: view.gist, importance: view.importance };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "mmtr_recall",
      description:
        "Search long-term memory. Always search before answering anything that depends on the past (names, dates, promises, what happened before).",
      parameters: {
        query: { type: "string", required: true, description: "A few keywords, not a full sentence." },
        topK: { type: "number", required: false, description: "How many memories to return (default 4)" },
      },
      output: {
        schema: { type: "object", required: true, additionalProperties: true, properties: {} },
        render: (_a, v) => text(v?.block || "（没有翻到相关记忆）"),
      },
      execute: async (args) => {
        const r = await core.getContext(String(args.query), { style: "full", topK: Number(args.topK) || 4 });
        return { block: String(r.block || ""), count: (r.items || []).length };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "mmtr_status",
      description: "Current memory state: clock, relation dimensions, open promises, what is still active in memory.",
      parameters: {},
      output: {
        schema: { type: "object", required: true, additionalProperties: true, properties: {} },
        render: (_a, v) => text(v?.block || ""),
      },
      execute: async () => {
        const w = await core.wake({ format: "full" });
        return { block: String(w.systemBlock || "") };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "mmtr_promise",
      description:
        "Record a promise the user (or the assistant) made. Due time is parsed by code, never guessed: pass natural language and the core validates it.",
      parameters: {
        what: { type: "string", required: true, description: "The promise, one line." },
        due: { type: "string", required: false, description: "When, e.g. 'tomorrow 06:20' / '30 minutes later' / ISO time. Omit if unclear." },
      },
      output: {
        schema: { type: "object", required: true, additionalProperties: true, properties: {} },
        render: (_a, v) => text("约定记下了" + (v?.dueText ? "，时间 " + v.dueText : "（时间待定）")),
      },
      execute: async (args) => {
        const r = await core.makePromise({ what: String(args.what), due: args.due ?? null });
        return { id: r.id, dueAt: r.dueAt, dueText: r.dueAt ? new Date(r.dueAt).toISOString() : null, ok: r.ok };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "mmtr_settle",
      description: "Settle a promise: kept or broken.",
      parameters: {
        id: { type: "string", required: true, description: "Promise memory id" },
        outcome: { type: "string", required: true, description: "kept | broken" },
      },
      output: {
        schema: { type: "object", required: true, additionalProperties: true, properties: {} },
        render: (_a, v) => text("约定已结算：" + (v?.state || "")),
      },
      execute: async (args) => {
        const v = core.resolvePromise(String(args.id), args.outcome === "broken" ? "broken" : "kept");
        if (!v) throw new Error("no such promise");
        return { id: v.id, state: v.promiseState };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "mmtr_forget",
      description: "Invalidate one memory by id (soft delete, keeps an audit trail).",
      parameters: { id: { type: "string", required: true, description: "memory id" } },
      output: {
        schema: { type: "object", required: true, additionalProperties: true, properties: {} },
        render: (_a, v) => text(v?.ok ? "已作废" : "没找到"),
      },
      execute: async (args) => {
        const ok = await core.forget(String(args.id));
        return { ok };
      },
    }),
  );
}
