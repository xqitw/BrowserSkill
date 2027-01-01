import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "@/session-manager/manager";
import type { RawMouseParams } from "@/transport/types";
import { handleRawMouse } from "../raw_mouse";
import { type CdpRunner, createStubCdpRunner } from "../shared";

interface Call {
  method: string;
  params?: Record<string, unknown>;
}

async function fixture() {
  const manager = new SessionManager({
    agentWindow: {
      create: async () => ({ windowId: 100, initialTabIds: [] }),
      remove: async () => {},
      ensureActiveTab: async () => 4,
    },
  });
  const ctx = await manager.start("aa11");
  ctx.refStore.set("e3", 1234, { tabId: 4 });
  const abort = new AbortController();
  const calls: Call[] = [];
  const hooks = {
    reply: (_call: Call): object | undefined => undefined,
  };
  const send = async <T>(
    target: { tabId: number },
    method: string,
    params?: object,
  ): Promise<T> => {
    const call = { method, params: params as Call["params"] };
    calls.push(call);
    const override = hooks.reply(call);
    if (override) return override as T;
    const args = call.params ?? {};
    if (method === "Runtime.evaluate" && args.expression === "document.visibilityState")
      return { result: { value: "visible" } } as T;
    const replies: Record<string, unknown> = {
      "DOM.getDocument": { root: { nodeId: 1 } },
      "DOM.querySelector": { nodeId: 2 },
      "DOM.describeNode": { node: { backendNodeId: 1234 } },
      "Input.dispatchMouseEvent": {},
      "Runtime.evaluate": { result: { value: { width: 200, height: 100 } } },
      "Page.getLayoutMetrics": {
        cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 },
      },
    };
    if (!(method in replies)) throw new Error(`unexpected CDP call ${method}`);
    return replies[method] as T;
  };
  const trackSessionTab = vi.fn();
  const cdp: CdpRunner = createStubCdpRunner({
    send: (tabId, method, params) => send({ tabId }, method, params),
    trackSessionTab,
  });
  const tabsApi = {
    get: vi.fn(async (id: number) => ({ id, windowId: 100, active: true }) as chrome.tabs.Tab),
    query: vi.fn(async () => [{ id: 4, windowId: 100, active: true } as chrome.tabs.Tab]),
  };
  const dispatched = () =>
    calls.filter((c) => c.method === "Input.dispatchMouseEvent") as Array<
      Call & { params: Record<string, unknown> }
    >;
  const run = (params: Partial<RawMouseParams> = {}) =>
    handleRawMouse(
      manager,
      {
        session_id: "aa11",
        actions: [{ kind: "pressed", x: 100, y: 200 }],
        ...params,
      } as RawMouseParams,
      { cdp, tabsApi, signal: abort.signal },
    );
  return { ctx, calls, hooks, abort, dispatched, run };
}

afterEach(() => vi.restoreAllMocks());

describe("handleRawMouse", () => {
  it("gaps consecutive presses so the page sees separate clicks", async () => {
    const f = await fixture();
    const before = Date.now();
    const mousePressedAt: number[] = [];
    f.hooks.reply = (call) => {
      if (
        call.method === "Input.dispatchMouseEvent" &&
        (call.params as Record<string, unknown> | undefined)?.type === "mousePressed"
      )
        mousePressedAt.push(Date.now());
      return undefined;
    };
    const result = await f.run({
      actions: [
        { kind: "pressed", x: 100, y: 200 },
        { kind: "released", x: 100, y: 200 },
        { kind: "pressed", x: 300, y: 200 },
        { kind: "released", x: 300, y: 200 },
      ],
    });
    expect(result).toMatchObject({ tab_id: 4, dispatched: 4 });
    // 间隔只加在按压之间：第一击立即派发（≈before），第二击落在间隔窗后。
    // 阈值 330 而非 350：留余量吃掉 setTimeout 相对 Date.now() 的毫秒取整（可能早触发 ≤1ms）；
    // 首击相对 before 的偏移只会抬高测量值，不是余量来源
    expect(mousePressedAt).toHaveLength(2);
    expect(mousePressedAt[0] - before).toBeLessThan(100);
    expect(mousePressedAt[1] - before).toBeGreaterThanOrEqual(330);
  });
  it("keeps the pressed button across moved and clears on release", async () => {
    const f = await fixture();
    const result = await f.run({
      actions: [
        { kind: "pressed", x: 100, y: 200 },
        { kind: "moved", x: 150, y: 210 },
        { kind: "released", x: 150, y: 210 },
      ],
    });
    expect(result).toMatchObject({ tab_id: 4, dispatched: 3 });
    const sent = f.dispatched().map((c) => ({
      type: c.params.type,
      button: c.params.button,
      buttons: c.params.buttons,
      clickCount: c.params.clickCount,
    }));
    expect(sent).toEqual([
      { type: "mousePressed", button: "left", buttons: 1, clickCount: 1 },
      { type: "mouseMoved", button: "left", buttons: 1, clickCount: undefined },
      { type: "mouseReleased", button: "left", buttons: 0, clickCount: 1 },
    ]);
  });

  it("keeps a right-button gesture on the held button through moved/released", async () => {
    const f = await fixture();
    const result = await f.run({
      actions: [
        { kind: "pressed", x: 100, y: 200, button: "right" },
        { kind: "moved", x: 150, y: 210 },
        { kind: "released", x: 150, y: 210 },
      ],
    });
    expect(result).toMatchObject({ dispatched: 3 });
    const sent = f.dispatched().map((c) => ({
      type: c.params.type,
      button: c.params.button,
      buttons: c.params.buttons,
    }));
    expect(sent).toEqual([
      { type: "mousePressed", button: "right", buttons: 2 },
      { type: "mouseMoved", button: "right", buttons: 2 },
      { type: "mouseReleased", button: "right", buttons: 0 },
    ]);
  });

  it("carries click_count into released for Firefox dblclick detection", async () => {
    const f = await fixture();
    const result = await f.run({
      actions: [
        { kind: "pressed", x: 100, y: 200, click_count: 2 },
        { kind: "released", x: 100, y: 200, click_count: 2 },
      ],
    });
    expect(result).toMatchObject({ dispatched: 2 });
    const sent = f.dispatched().map((c) => c.params.clickCount);
    expect(sent).toEqual([2, 2]);
  });

  it("inherits the pressed click_count when released omits it", async () => {
    const f = await fixture();
    const result = await f.run({
      actions: [
        { kind: "pressed", x: 100, y: 200, click_count: 2 },
        { kind: "released", x: 100, y: 200 },
      ],
    });
    expect(result).toMatchObject({ dispatched: 2 });
    const sent = f.dispatched().map((c) => c.params.clickCount);
    expect(sent).toEqual([2, 2]);
  });

  it("does not synthesize a release when the first press fails", async () => {
    const f = await fixture();
    f.hooks.reply = (call) => {
      if (call.params?.type === "mousePressed") throw new Error("injected failure");
      return undefined;
    };
    const result = await f.run({
      actions: [
        { kind: "pressed", x: 100, y: 200 },
        { kind: "moved", x: 150, y: 210 },
      ],
    });
    expect(result).toMatchObject({ code: "cdp_failed", data: { effect_state: "unknown" } });
    // pressed 未按上即失败：不得补发任何 mouseReleased（否则 Firefox synthetic 会在原点合成点击）
    expect(f.dispatched().filter((c) => c.params.type === "mouseReleased")).toHaveLength(0);
  });

  it("releases the held button when the deadline hits mid-gesture", async () => {
    const f = await fixture();
    f.hooks.reply = (call) => {
      // moved 派发完成后拖过 deadline：released 之前命中检查
      if (call.params?.type === "mouseMoved")
        return new Promise((resolve) => setTimeout(resolve, 30)) as object;
      return undefined;
    };
    const result = await f.run({
      timeout_ms: 10,
      actions: [
        { kind: "pressed", x: 100, y: 200 },
        { kind: "moved", x: 150, y: 210 },
        { kind: "released", x: 150, y: 210 },
      ],
    });
    expect(result).toMatchObject({ code: "timeout", data: { dispatched: 2 } });
    const sent = f.dispatched();
    expect(sent.at(-1)?.params).toMatchObject({ type: "mouseReleased", buttons: 0 });
  });

  it("releases the held button when a dispatch fails mid-gesture", async () => {
    const f = await fixture();
    f.hooks.reply = (call) => {
      if (call.params?.type === "mouseMoved") throw new Error("injected failure");
      return undefined;
    };
    const result = await f.run({
      actions: [
        { kind: "pressed", x: 100, y: 200 },
        { kind: "moved", x: 150, y: 210 },
        { kind: "released", x: 150, y: 210 },
      ],
    });
    expect(result).toMatchObject({ code: "cdp_failed", data: { effect_state: "unknown" } });
    const sent = f.dispatched();
    expect(sent.at(-1)?.params).toMatchObject({ type: "mouseReleased", buttons: 0 });
    expect(sent.filter((c) => c.params.type === "mouseMoved")).toHaveLength(1);
  });
});
