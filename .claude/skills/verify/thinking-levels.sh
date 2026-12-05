#!/usr/bin/env bash
set -euo pipefail

bun --cwd packages/shared --eval '
  import { deepStrictEqual, strictEqual } from "node:assert";
  import {
    decodeLegacyThinking, parseThinking, thinkingBudget, thinkingForBudget, toNative,
  } from "@hyperneo/shared/thinking";

  const saved = decodeLegacyThinking(" THINK32K ", "level");
  strictEqual(saved, "xhigh");
  const budget = thinkingBudget(saved);
  const requested = thinkingForBudget(budget);
  const result = {
    saved,
    budget,
    chat: toNative(requested, { bridge: "openai-chat", model: "gpt-5.5" }),
    responses: toNative(requested, { bridge: "openai-responses", model: "gpt-5.5" }),
    oxap: toNative("off", { harness: "oxap-codex", publishedEfforts: ["none", "high"] }),
    copilot: toNative("off", { provider: "anthropic-copilot", publishedEfforts: ["medium", "high"] }),
    invalidEffortRejected: parseThinking("auto") === undefined,
  };
  deepStrictEqual(result, {
    saved: "xhigh", budget: 31999, chat: "high", responses: "xhigh",
    oxap: "off", copilot: "medium", invalidEffortRejected: true,
  });
  console.log(JSON.stringify({ ...result, observations: Object.keys(result).length }));
'
