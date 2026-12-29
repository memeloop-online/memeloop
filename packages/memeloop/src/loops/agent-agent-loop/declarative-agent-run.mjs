// @ts-check

function resourceName(value) {
  const normalized = value.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  return (normalized || "agent-run").slice(0, 48);
}

/** @param {import('../../loopAPI/agent-agent-loop/loop.js').AgentAgentScriptContext} ctx */
export default async function run(ctx) {
  const metadata = ctx.profile?.metadata ?? {};
  const required = ["agent-workload-create", "agent-run-create"];
  if (metadata.waitForCompletion === true) required.push("agent-run-wait");
  try {
    await Promise.all(required.map(name => ctx.tools.describe(name)));
  } catch (cause) {
    ctx.input.signal?.throwIfAborted();
    throw new Error("declarative-agent-run requires the orchestration resource facade", { cause });
  }

  const agents = ctx.context?.agents ?? metadata.agents;
  const first = Array.isArray(agents) ? agents[0] : undefined;
  const childProfileId = typeof metadata.childProfileId === "string"
    ? metadata.childProfileId
    : typeof first === "string" ? first : first?.profileId ?? first?.profile;
  if (!childProfileId) {
    throw new Error("declarative-agent-run requires metadata.childProfileId or one configured agent");
  }

  const baseName = resourceName(`child-${ctx.input.conversationId}`);
  const workloadName = `${baseName}-workload`;
  const runName = `${baseName}-run`;
  const workload = await ctx.tools.call("agent-workload-create", {
    name: workloadName,
    profileId: childProfileId,
    promptReference: `conversation:${ctx.input.conversationId}:input`,
    trust: "restricted",
    placement: {
      nodeSelector: { "memeloop.io/worker-pool": "restricted" },
      antiAffinity: [ctx.input.conversationId],
    },
    modelPolicy: {
      modelClass: "local-model",
      budget: { maxTokens: 8_192 },
    },
    toolPolicy: {
      defaultAction: "deny",
      allowedToolClasses: ["read-only"],
    },
    networkPolicy: {
      networkClass: "restricted-egress",
      egress: "restricted",
    },
    storagePolicy: {
      storageClass: "ephemeral",
    },
    completionPolicy: "complete",
    idempotencyKey: `${ctx.input.conversationId}:workload`,
  });
  const agentRun = await ctx.tools.call("agent-run-create", {
    name: runName,
    workloadName: workload.metadata.name,
    workloadNamespace: workload.metadata.namespace,
    promptReference: `conversation:${ctx.input.conversationId}:input`,
    timeoutMs: 120_000,
    idempotencyKey: `${ctx.input.conversationId}:run`,
  });

  if (metadata.waitForCompletion === true) {
    await ctx.tools.call("agent-run-wait", {
      name: agentRun.metadata.name,
      condition: { type: "Completed", status: "True" },
      timeout: 5_000,
      interval: 100,
    });
  }

  ctx.finish(`scheduled ${workload.metadata.name}/${agentRun.metadata.name}`);
}
