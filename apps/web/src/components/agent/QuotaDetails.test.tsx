// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { QuotaDetails, QuotaSummaryButton } from "./QuotaDetails";
import { summarizeQuota, type QuotaAgent } from "./subscriptionQuota";

const now = Date.parse("2026-12-10T12:00:00Z");
const agent = (id: QuotaAgent["id"], quota: Omit<QuotaAgent["quota"], "fetchedAt">): QuotaAgent => ({
  id, models: [], modelLabels: {}, modelOptions: {}, hostNames: [], auth: "subscription",
  quota: { ...quota, fetchedAt: new Date(now - 120_000).toISOString() },
});

const claude = agent("claude", {
  plan: "Max",
  buckets: [
    { id: "five_hour", label: "5-hour", remainingPercent: 0, resetsAt: "2026-12-10T12:42:00Z" },
    { id: "weekly", label: "Weekly", remainingPercent: 67, resetsAt: "2026-12-10T11:59:00Z" },
  ],
});
const codex = agent("codex", { unlimited: true, buckets: [] });

it("names a different subscription in the footer and distinguishes low, unlimited and unavailable quota", () => {
  expect(summarizeQuota([claude, codex], { agent: "claude" })).toMatchObject({
    quotaPillText: "0% left", activeQuotaLow: true, activeQuotaTitle: "Claude · 5h 0% · Weekly 67% left",
  });
  expect(summarizeQuota([claude, codex], { agent: "codex" })).toMatchObject({
    quotaPillText: "Unlimited", activeQuotaLow: false,
  });
  expect(summarizeQuota([claude, codex], { agent: "ollama" }).quotaPillText).toBe("Claude 0% left");
  expect(summarizeQuota([{ ...claude, auth: "api_key" }], { agent: "claude" }).quotaPillText).toBeUndefined();
});

it("keeps each provider's readings visible while refreshing and lets the editor close the drawer", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(Date, "now").mockReturnValue(now);
  const container = document.createElement("div");
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const onOpen = vi.fn(), onRefresh = vi.fn(), onDone = vi.fn();
  const providers = [claude, codex];
  const summary = summarizeQuota(providers, { agent: "claude" });
  act(() => root.render(
    <QuotaSummaryButton pillText={summary.quotaPillText!} low={summary.activeQuotaLow} title={summary.activeQuotaTitle} onOpen={onOpen} />,
  ));
  const button = container.querySelector("button")!;
  expect(button.textContent).toBe("0% left");
  expect(button.getAttribute("aria-description")).toBe(summary.activeQuotaTitle);
  button.click();
  expect(onOpen).toHaveBeenCalledOnce();

  const renderDetails = (refreshing: boolean) => act(() => root.render(
    <QuotaDetails quotaProviders={providers} refreshingQuota={refreshing} onRefresh={onRefresh} onDone={onDone} />,
  ));
  renderDetails(false);
  expect(container.textContent).toContain("Updated 2m ago");
  const readings = container.querySelector('[data-quota-card="claude"]')!;
  expect(readings.textContent).toContain("5 hours");
  expect(readings.textContent).toContain("Resets in 42m");
  expect(readings.textContent).toContain("Resets soon");
  expect(readings.textContent).toContain("67%");
  expect(Array.from(readings.querySelectorAll<HTMLElement>("div[style]"), (el) => el.style.width)).toEqual(["0%", "67%"]);
  expect(container.querySelector('[data-quota-card="codex"]')!.textContent).toContain("Unlimited");
  const refresh = container.querySelector<HTMLButtonElement>('[aria-label="Refresh subscription quota"]')!;
  refresh.click();
  expect(onRefresh).toHaveBeenCalledOnce();
  renderDetails(true);
  expect(refresh.disabled).toBe(true);
  expect(container.textContent).toContain("Refreshing…");
  expect(container.textContent).toContain("67%");
  container.querySelector<HTMLButtonElement>('[aria-expanded="true"]')!.click();
  expect(onDone).toHaveBeenCalledOnce();
});
