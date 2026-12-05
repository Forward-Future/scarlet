// @vitest-environment happy-dom
import { expect, it } from "vitest";
import type { AgentAvailability } from "@scarlet/shared";
import type { ProviderSettingsView } from "../../lib/desktop";
import { providerStatus } from "./ProviderSettings";

const noCustom = { url: null, urlFromEnv: false, hasKey: false, keyFromEnv: false, disabled: false };
const noKey = { hasKey: false, keyFromEnv: false, disabled: false };
const settings: ProviderSettingsView = {
  ollama: { url: null, disabled: false },
  lmstudio: { url: null, disabled: true },
  openrouter: noKey,
  deepseek: noKey,
  minimax: noKey,
  custom: noCustom,
};
const claude: AgentAvailability = { id: "claude", installed: true, loggedIn: true };

it("says in a few words where each provider stands", () => {
  expect(providerStatus("ollama", { id: "ollama", installed: true, loggedIn: true, models: ["qwen3:8b", "gpt-oss:20b"] }, claude, settings)).toBe("2 models ready");
  expect(providerStatus("ollama", { id: "ollama", installed: false }, claude, settings)).toBe("Not running. Start Ollama on this computer.");
  const remote = { ...settings, ollama: { url: "http://gpu:11434", disabled: false } };
  expect(providerStatus("ollama", { id: "ollama", installed: false }, claude, remote)).toBe("Couldn’t reach Ollama at http://gpu:11434.");
  expect(providerStatus("ollama", { id: "ollama", installed: true, loggedIn: true, models: ["qwen3:8b"] }, claude, remote)).toBe("1 model ready · http://gpu:11434");
  expect(providerStatus("ollama", { id: "ollama", installed: true, loggedIn: true, models: [] }, claude, settings)).toMatch(/none of its models can use tools/);
  expect(providerStatus("lmstudio", undefined, claude, settings)).toBe("Off");
  expect(providerStatus("openrouter", { id: "openrouter", installed: false }, claude, settings)).toBe("Add your OpenRouter key to use its models.");
  const keyed = { ...settings, openrouter: { hasKey: true, keyFromEnv: false, disabled: false } };
  expect(providerStatus("openrouter", { id: "openrouter", installed: true, loggedIn: false }, claude, keyed)).toBe("OpenRouter didn’t accept this key.");
  expect(providerStatus("openrouter", { id: "openrouter", installed: true, loggedIn: true, models: ["a/b", "c/d", "e/f"] }, claude, keyed)).toMatch(/^3 models\. Turn on/);
  // DeepSeek and MiniMax are key-only providers whose models are listed without opting in.
  expect(providerStatus("deepseek", { id: "deepseek", installed: false }, claude, settings)).toBe("Add your DeepSeek key to use its models.");
  const deepseek = { ...settings, deepseek: { hasKey: true, keyFromEnv: false, disabled: false } };
  expect(providerStatus("deepseek", { id: "deepseek", installed: true, loggedIn: true, models: ["deepseek-flash", "deepseek-v4-pro"] }, claude, deepseek))
    .toBe("2 models ready");
  expect(providerStatus("minimax", { id: "minimax", installed: true, loggedIn: false }, claude, settings)).toBe("Add your MiniMax key to use its models.");
  // A custom endpoint: its address first, then whether it answered, took the key and lists models.
  expect(providerStatus("custom", { id: "custom", installed: false }, claude, settings)).toBe("Add the address of a server or proxy that speaks Anthropic’s API.");
  const gateway = { ...settings, custom: { ...noCustom, url: "http://127.0.0.1:10100" } };
  expect(providerStatus("custom", { id: "custom", installed: false }, claude, gateway)).toBe("Couldn’t reach http://127.0.0.1:10100.");
  expect(providerStatus("custom", { id: "custom", installed: true, loggedIn: false, models: [] }, claude, gateway)).toBe("The server needs a key.");
  const keyedGateway = { ...settings, custom: { ...gateway.custom, hasKey: true } };
  expect(providerStatus("custom", { id: "custom", installed: true, loggedIn: false, models: [] }, claude, keyedGateway)).toBe("The server didn’t accept this key.");
  expect(providerStatus("custom", { id: "custom", installed: true, loggedIn: true, models: [] }, claude, gateway)).toBe("Reached, but it lists no models.");
  expect(providerStatus("custom", { id: "custom", installed: true, loggedIn: true, models: ["a", "b"] }, claude, keyedGateway)).toBe("2 models ready · http://127.0.0.1:10100");
  expect(providerStatus("custom", undefined, claude, { ...settings, custom: { ...noCustom, disabled: true } })).toBe("Off");
  // Claude Code runs the edit, so without it nothing here can.
  expect(providerStatus("ollama", { id: "ollama", installed: false }, { id: "claude", installed: false }, settings)).toMatch(/^Needs Claude Code/);
});
