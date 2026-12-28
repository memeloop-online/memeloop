// @ts-check

// This identifier outlives individual source revisions. The runtime binds it
// to the exact normalized source digest and active profile version before it
// exposes durable milestones to the script.
export const checkpoint = {
  id: "agent-agent-quality-gate",
  version: "1",
};

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

function asEntries(value, fallback) {
  return Array.isArray(value) && value.length > 0 ? value : fallback;
}

function resultText(result) {
  return result.text || reviewText(result);
}

function reviewText(result) {
  const text = result.text || "No child agent output.";
  if (!result.failures.length) return text;
  const failures = result.failures.map(({ profileId, error }) => `${profileId}: ${error}`);
  return `${text}\n\nFailed child agents:\n${failures.join("\n")}`;
}

function approved(result) {
  return (
    result.failures.length === 0 &&
    result.results.length > 0 &&
    result.results.every((item) => /^\s*APPROVED\b/imu.test(item.text))
  );
}

function feedbackBlock(history) {
  if (history.length === 0) return "No prior review feedback.";
  return history
    .map((entry) =>
      [
        `Iteration ${entry.iteration}`,
        `Attempt:\n${resultText(entry.attempt)}`,
        `Review:\n${reviewText(entry.review)}`,
      ].join("\n\n"),
    )
    .join("\n\n---\n\n");
}

function workerPrompt(goal, iteration, previousAttempt, history) {
  if (!previousAttempt) return goal;
  return [
    "Continue working on the original goal until the reviewer can approve it.",
    "Do not summarize the review. Produce the corrected deliverable itself.",
    `Original goal:\n${goal}`,
    `Previous deliverable:\n${resultText(previousAttempt)}`,
    `Review history:\n${feedbackBlock(history)}`,
    `This is revision attempt ${iteration}.`,
  ].join("\n\n");
}

function reviewPrompt(goal, attempt, history) {
  return [
    "You are the quality gate for this delegated agent run.",
    "Return APPROVED on the first line only when the deliverable fully satisfies the original goal and is ready to send to the user.",
    "Return REVISE on the first line when more work is required, followed by concrete blocking issues and exact changes needed.",
    "Do not approve partial progress.",
    `Original goal:\n${goal}`,
    `Candidate deliverable:\n${resultText(attempt)}`,
    `Earlier review history:\n${feedbackBlock(history)}`,
  ].join("\n\n");
}

async function runBatch(ctx, mode, entries, phase, iteration, prompt) {
  const agents = entries.flatMap((entry, index) => {
    const profileId = typeof entry === "string" ? entry : entry.profileId ?? entry.profile;
    if (!profileId) return [];
    const conversationId = entry.conversationId ?? `${ctx.input.conversationId}:${phase}:${iteration}:${index}`;
    return [{ profileId, conversationId, prompt, ...(entry.runId ? { runId: entry.runId } : {}) }];
  });
  const runOne = async (agent) => {
    try {
      return { result: await ctx.tools.call("agent-delegate", { ...agent, background: false }) };
    } catch (error) {
      if (ctx.isCancelled()) return {};
      const { profileId, conversationId } = agent;
      const message = error instanceof Error ? error.message : "Child agent execution failed";
      return { failure: { profileId, conversationId, error: message } };
    }
  };

  const outcomes = [];
  if (mode === "sequential") {
    for (const agent of agents) {
      if (ctx.isCancelled()) break;
      outcomes.push(await runOne(agent));
    }
  } else {
    outcomes.push(...await Promise.all(agents.map(runOne)));
  }
  const results = outcomes.flatMap(({ result }) => result ? [result] : []);
  const failures = outcomes.flatMap(({ failure }) => failure ? [failure] : []);
  return { results, failures, text: results.map(result => result.text).filter(Boolean).join("\n\n") };
}

/** @param {import('../../loopAPI/agent-agent-loop/loop.js').AgentAgentScriptContext} ctx */
export default async function run(ctx) {
  const metadata = ctx.profile?.metadata ?? {};
  const goal = ctx.input.message;
  const maxIterations = positiveInteger(metadata.maxIterations, 4);
  const mode = metadata.mode === "sequential" ? "sequential" : "parallel";
  const reviewMode = metadata.reviewMode === "sequential" ? "sequential" : "parallel";
  const defaultAgents = ctx.context?.agents ?? asEntries(metadata.agents, []);
  const workers = asEntries(metadata.workers, asEntries(metadata.draftAgents, defaultAgents));
  const reviewers = asEntries(metadata.reviewers, asEntries(metadata.reviewAgents, defaultAgents));
  const fixers = asEntries(metadata.fixers, asEntries(metadata.revisionAgents, workers));
  const history = [];
  let attempt;

  if (workers.length === 0 || reviewers.length === 0) {
    ctx.finish(
      "AgentAgent quality gate requires worker and reviewer agents. Configure metadata.workers/reviewers or metadata.agents.",
    );
    return;
  }

  for (let iteration = 1; iteration <= maxIterations; iteration += 1) {
    if (ctx.isCancelled()) return;
    const activeWorkers = iteration === 1 ? workers : fixers;
    const attemptKey = `quality-gate:${iteration}:attempt`;
    const previousAttempt = attempt;
    const savedAttempt = await ctx.loadCheckpoint(attemptKey);
    if (savedAttempt) {
      attempt = savedAttempt;
    } else {
      ctx.emit({
        type: "thinking",
        data: { status: "quality-gate-work", conversationId: ctx.input.conversationId, iteration },
      });
      const prompt = workerPrompt(goal, iteration, previousAttempt, history);
      attempt = await runBatch(ctx, mode, activeWorkers, "work", iteration, prompt);
      if (ctx.isCancelled()) return;
      await ctx.checkpoint(attemptKey, attempt);
    }

    if (attempt.failures.length > 0 && attempt.results.length === 0) {
      history.push({
        iteration,
        attempt,
        review: { results: [], failures: attempt.failures, text: "" },
      });
      continue;
    }

    const reviewKey = `quality-gate:${iteration}:review`;
    let review = await ctx.loadCheckpoint(reviewKey);
    if (!review) {
      ctx.emit({
        type: "thinking",
        data: {
          status: "quality-gate-review",
          conversationId: ctx.input.conversationId,
          iteration,
        },
      });
      const prompt = reviewPrompt(goal, attempt, history);
      review = await runBatch(ctx, reviewMode, reviewers, "review", iteration, prompt);
      if (ctx.isCancelled()) return;
      await ctx.checkpoint(reviewKey, review);
    }
    history.push({ iteration, attempt, review });

    if (approved(review)) {
      ctx.finish(resultText(attempt));
      return;
    }
  }

  ctx.finish(
    [
      "Quality gate did not approve the delegated work before the iteration limit.",
      attempt ? resultText(attempt) : "No deliverable was produced.",
      "Review trail:",
      feedbackBlock(history),
    ]
      .filter(Boolean)
      .join("\n\n"),
  );
}
