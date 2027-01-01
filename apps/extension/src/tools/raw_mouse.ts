//! `tool.raw_mouse` — ordered raw viewport-coordinate mouse dispatch.
//!
//! The escape hatch for canvas-style surfaces that have no DOM/visual refs:
//! every action is a literal `Input.dispatchMouseEvent` payload. No semantic
//! resolution, no hit-test verification, no overlay interposition — callers
//! own the coordinates and must verify outcomes from screenshots or page state.

import type { SessionManager } from "@/session-manager/manager";
import type { RawMouseParams, RawMouseResult, RpcError } from "@/transport/types";
import { attachDialogs, markDialogCursor } from "./dialogs";
import { withInputReady } from "./input-readiness";
import { type InteractionDeps, modifiersBitfield } from "./interaction";
import { enforceAgentWindow, isRpcError, lookupSession, resolveTargetTab } from "./shared";

const MOUSE_BUTTONS = { left: 1, right: 2, middle: 4 } as const;
const VALID_KINDS = ["pressed", "moved", "released"] as const;
const MAX_ACTIONS = 64;

export function validateRawMouse(params: RawMouseParams): RpcError | null {
  if (!params.actions.length)
    return {
      code: "invalid_params",
      message: "raw-mouse requires at least one action (complete press→move→release gestures only)",
    };
  if (params.actions.length > MAX_ACTIONS)
    return {
      code: "invalid_params",
      message: `raw-mouse accepts at most ${MAX_ACTIONS} actions per call`,
    };
  for (const [index, action] of params.actions.entries()) {
    if (!VALID_KINDS.includes(action.kind as (typeof VALID_KINDS)[number]))
      return { code: "invalid_params", message: `actions[${index}].kind is not a mouse kind` };
    if (!Number.isFinite(action.x) || !Number.isFinite(action.y) || action.x < 0 || action.y < 0)
      return {
        code: "invalid_params",
        message: `actions[${index}] coordinates must be non-negative finite`,
      };
    if (action.kind === "pressed" && (action.click_count ?? 1) < 1)
      return { code: "invalid_params", message: `actions[${index}].click_count must be ≥ 1` };
    if (
      action.modifiers !== undefined &&
      (!Array.isArray(action.modifiers) ||
        action.modifiers.some((value) => !["alt", "ctrl", "shift", "meta"].includes(value)))
    )
      return { code: "invalid_params", message: `actions[${index}].modifiers is invalid` };
  }
  return null;
}

/** Dispatch the ordered actions inside one input-ready window; dialogs are
 * tracked so callers can surface native dialogs raised mid-gesture. */
export async function handleRawMouse(
  manager: SessionManager,
  params: RawMouseParams,
  deps: InteractionDeps,
): Promise<RawMouseResult | RpcError> {
  const invalid = validateRawMouse(params);
  if (invalid) return invalid;
  const ctx = lookupSession(manager, params, "raw-mouse");
  if (isRpcError(ctx)) return ctx;
  const observationId = ctx.refStore.observationId;
  if (
    ctx.controlPolicy !== "target" &&
    params.observation_id !== undefined &&
    params.observation_id !== observationId
  )
    return {
      code: "not_found",
      message: "observation expired; observe again before raw input",
      data: { effect_state: "none" },
    };

  const tab = await resolveTargetTab(manager, ctx, params.tab_id, deps.tabsApi);
  if (isRpcError(tab)) return tab;
  const denied = enforceAgentWindow(ctx, tab, "raw-mouse");
  if (denied) return denied;
  deps.cdp.trackSessionTab?.(ctx.sessionId, tab.tabId);

  const deadline = Date.now() + (params.timeout_ms ?? 30000);
  let dispatched = 0;
  try {
    return await withInputReady(
      ctx,
      tab.tabId,
      { ...deps, deadline, preserveWindowFocus: true },
      async (input): Promise<RawMouseResult | RpcError> => {
        const cursor = markDialogCursor(deps.cdp, tab.tabId);
        // 按压状态跨 moved 动作保持：pressed 置位、released 清零——
        // 从 kind 直推会让每个 moved 都带左键按位，空白页面读出拖拽态
        let held = false;
        let heldButton: keyof typeof MOUSE_BUTTONS = "left";
        let heldClickCount = 1;
        let lastX = 0;
        let lastY = 0;
        // 两次按压之间注入最小间隔：零间隔连发会被页面合成 dblclick 或在
        // handler 处理完第一击前吞掉第二击（实测「第二点会丢」的根因），
        // 350ms 是人类连点节奏的下沿，足以让每次 click 被当独立处理
        const CLICK_GAP_MS = 350;
        let lastPressAt = 0;
        // 手势中途退出（超时/取消/异常）必须回收已按下的按键，
        // 否则 renderer 停在按下态，后续 click/drag 会被当成继续拖拽
        const releaseHeld = async (): Promise<void> => {
          if (!held) return;
          held = false;
          try {
            await deps.cdp.send(tab.tabId, "Input.dispatchMouseEvent", {
              type: "mouseReleased",
              x: lastX,
              y: lastY,
              button: heldButton,
              buttons: 0,
              clickCount: 1,
            });
          } catch {
            // 回收是尽最大努力：失败不掩盖原错误
          }
        };
        try {
          for (const [index, action] of params.actions.entries()) {
            if (Date.now() >= deadline) {
              await releaseHeld();
              return {
                code: "timeout",
                message: `raw-mouse timed out after ${dispatched} actions`,
                data: { effect_state: dispatched > 0 ? "unknown" : "none", dispatched },
              };
            }
            const requested = action.button ?? "left";
            const isPressed = action.kind === "pressed";
            const isReleased = action.kind === "released";
            if (isPressed) {
              const sinceLast = Date.now() - lastPressAt;
              if (lastPressAt > 0 && sinceLast < CLICK_GAP_MS) {
                await new Promise((r) => setTimeout(r, CLICK_GAP_MS - sinceLast));
              }
              lastPressAt = Date.now();
            }
            // 按压中的 moved/released 跟随按住的键：released 必须释放 pressed 记下的那个键
            const button = isPressed || !held ? requested : heldButton;
            // markSent 内含取消/超时检查，与 wheel/drag 时序对齐：首个事件派发前调用
            input.markSent();
            deps.onInputSent?.(tab.tabId);
            if (isPressed) {
              // 回收坐标取按下点；held 等派发成功后再置位，避免「未按上却补发释放」
              heldButton = requested;
              heldClickCount = action.click_count ?? 1;
              lastX = action.x;
              lastY = action.y;
            }
            await deps.cdp.send(tab.tabId, "Input.dispatchMouseEvent", {
              type: isPressed ? "mousePressed" : isReleased ? "mouseReleased" : "mouseMoved",
              x: action.x,
              y: action.y,
              button,
              buttons: isReleased ? 0 : isPressed || held ? MOUSE_BUTTONS[button] : 0,
              modifiers: modifiersBitfield(action.modifiers),
              // Firefox shim 以 released 的 clickCount 判 dblclick：显式值直映优先，
              // 省略时按 gesture 语义继承该手势 pressed 的计数（schema 注释口径）
              ...(action.kind !== "moved"
                ? { clickCount: action.click_count ?? (isReleased && held ? heldClickCount : 1) }
                : {}),
            });
            if (isPressed) held = true;
            if (isReleased) held = false;
            if (!isPressed) {
              lastX = action.x;
              lastY = action.y;
            }
            dispatched = index + 1;
          }
          return attachDialogs(deps.cdp, tab.tabId, cursor, {
            tab_id: tab.tabId,
            dispatched,
          });
        } catch (error) {
          await releaseHeld();
          throw error;
        }
      },
    );
  } catch (error) {
    return {
      code: deps.signal?.aborted ? "cancelled" : "cdp_failed",
      message: error instanceof Error ? error.message : String(error),
      data: { effect_state: dispatched > 0 ? "unknown" : "none", dispatched },
    };
  }
}
