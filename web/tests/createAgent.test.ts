import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { computerEfforts, computerCanSelectModel, computerName, computerReportedModels, computerUsesCustomModelEndpoint, runtimesForComputer, computersForUser } from "../src/lib/createAgent.js";
import { visibleNodeAgentNames } from "../src/lib/adminHelpers.js";

describe("create agent options", () => {
  it("intersects effort levels for the selected runtime across live runners", () => {
    const node = {
      id: "a", workspaceId: "mac", userId: "alice", status: "ready", capabilities: ["reasoning-effort"],
      supportedAgents: ["codex", "pi"], agentDetails: {
        codex: { reasoningEfforts: { shared: ["ultra"] } },
        pi: { reasoningEfforts: { shared: ["off", "high"] } },
      },
    };
    const second = { ...node, id: "b", agentDetails: { pi: { reasoningEfforts: { shared: ["high"] } } } };
    const choices = (nodes: typeof second[]) => computerEfforts(nodes, "device:alice:mac", "pi", "shared");
    assert.deepEqual(choices([node, second]), ["high"]);
    assert.deepEqual(choices([node, { ...second, status: "offline" }]), ["off", "high"]);
    assert.deepEqual(choices([node, { ...second, capabilities: [] }]), []);
  });

  it("orders ready runtimes like Manage Agent Runtimes regardless of API order", () => {
    const agents = { pi: "ready", claude: "ready", grok: "ready", codex: "ready", opencode: "ready" } as const;
    const nodes = [{ id: "n1", userId: "alice", workspaceId: "mac", supportedAgents: Object.keys(agents) }];

    assert.deepEqual(
      runtimesForComputer(nodes, "device:alice:mac"),
      visibleNodeAgentNames({ agents }),
    );
    assert.deepEqual(
      runtimesForComputer([{ ...nodes[0], disabledAgents: ["claude", "opencode"] }], "device:alice:mac"),
      ["codex", "grok", "pi"],
    );
  });

  it("shows the computer name and never substitutes its workspace path", () => {
    const named = { id: "node-1", displayName: "Build Cloud", workspacePath: "/workspace/build" };
    const unnamed = { id: "node-2", workspacePath: "/Users/alice/private-project" };

    assert.equal(computerName(named), "Build Cloud");
    assert.equal(computerName(unnamed), "node-2");
  });

  it("lists each computer once even when it has several runtime nodes", () => {
    const nodes = [
      { id: "n1", userId: "alice", workspaceId: "m1", supportedAgents: ["claude"] },
      { id: "n2", userId: "alice", workspaceId: "m1", supportedAgents: ["codex"] },
    ];
    const computers = computersForUser(nodes, "alice");
    assert.equal(computers.length, 1);
  });

  it("offers both local and cloud computers assigned to the user", () => {
    const nodes = [
      { id: "local", userId: "alice", workspaceId: "mac", supportedAgents: ["claude"] },
      { id: "cloud", userId: "alice", managedNodeId: "cloud-1", supportedAgents: ["codex"] },
    ];

    assert.deepEqual(
      computersForUser(nodes, "alice").map(({ computerId, ownership }) => ({ computerId, ownership })),
      [
        { computerId: "device:alice:mac", ownership: "local" },
        { computerId: "managed:cloud-1", ownership: "managed" },
      ],
    );
  });

  it("unions runtimes across a computer's nodes and drops disabled ones", () => {
    const nodes = [
      { id: "n1", userId: "alice", workspaceId: "m1", supportedAgents: ["claude"] },
      {
        id: "n2",
        userId: "alice",
        workspaceId: "m1",
        supportedAgents: ["codex", "pi"],
        disabledAgents: ["pi"],
      },
    ];
    assert.deepEqual(
      runtimesForComputer(nodes, "device:alice:m1").sort(),
      ["claude", "codex"],
    );
  });

  it("excludes another user's computers", () => {
    const nodes = [
      { id: "n1", userId: "bob", workspaceId: "m1", supportedAgents: ["claude"] },
    ];
    assert.deepEqual(computersForUser(nodes, "alice"), []);
  });
});

describe("model selection on a computer", () => {
  const live = { userId: "alice", workspaceId: "mac", supportedAgents: ["claude"], status: "ready" };

  it("allows a model only when the live daemon running the runtime can pass it on", () => {
    const target = "device:alice:mac";
    assert.equal(computerCanSelectModel([{ ...live, id: "n1", capabilities: ["agent-model"] }], target, "claude"), true);
    assert.equal(computerCanSelectModel([{ ...live, id: "n1", capabilities: [] }], target, "claude"), false);
  });

  it("ignores stale node records and nodes that do not run the runtime", () => {
    const target = "device:alice:mac";
    const nodes = [
      { ...live, id: "new", capabilities: ["agent-model"] },
      { ...live, id: "old", status: "stopped", capabilities: [] },
      { ...live, id: "other", supportedAgents: ["codex"], capabilities: [] },
    ];
    assert.equal(computerCanSelectModel(nodes, target, "claude"), true);
  });

  it("does not block when no live node is known", () => {
    assert.equal(computerCanSelectModel([{ ...live, id: "n1", status: "stopped" }], "device:alice:mac", "claude"), true);
  });

  it("applies model capability and endpoint checks to running computers", () => {
    const target = "device:alice:mac";
    const running = { ...live, id: "n1", status: "running", customModelEndpoints: ["claude"] };
    assert.equal(computerCanSelectModel([running], target, "claude"), false);
    assert.equal(computerUsesCustomModelEndpoint([running], target, "claude"), true);
    const capable = { ...running, capabilities: ["agent-model", "endpoint-models"] };
    assert.equal(computerCanSelectModel([capable], target, "claude"), true);
    assert.equal(computerUsesCustomModelEndpoint([capable], target, "claude"), false);
  });

  it("flags a runtime its live node routes to a custom model endpoint", () => {
    const target = "device:alice:mac";
    const proxied = { ...live, id: "n1", customModelEndpoints: ["claude"] };
    assert.equal(computerUsesCustomModelEndpoint([proxied], target, "claude"), true);
    assert.equal(computerUsesCustomModelEndpoint([proxied], target, "codex"), false);
    assert.equal(computerUsesCustomModelEndpoint([{ ...proxied, status: "stopped" }], target, "claude"), false);
    assert.equal(computerUsesCustomModelEndpoint([{ ...live, id: "n1" }], target, "claude"), false);
    // A daemon that reports only the endpoint's own models needs no suppression.
    const endpointListed = { ...proxied, capabilities: ["agent-model", "endpoint-models"] };
    assert.equal(computerUsesCustomModelEndpoint([endpointListed], target, "claude"), false);
  });

  it("offers the models a runtime reports on the computer's live nodes, merged in order", () => {
    const target = "device:alice:mac";
    const nodes = [
      { ...live, id: "a", agentModels: { codex: ["gpt-6-luna", "gpt-5.6-terra"], claude: ["opus"] } },
      { ...live, id: "b", agentModels: { codex: ["gpt-5.6-terra", "gpt-5.6-luna"] } },
      { ...live, id: "old", status: "stopped", agentModels: { codex: ["gpt-retired"] } },
    ];
    assert.deepEqual(computerReportedModels(nodes, target, "codex"), ["gpt-6-luna", "gpt-5.6-terra", "gpt-5.6-luna"]);
    assert.deepEqual(computerReportedModels(nodes, target, "pi"), []);
    assert.deepEqual(computerReportedModels(nodes, "device:bob:pc", "codex"), []);
  });
});
