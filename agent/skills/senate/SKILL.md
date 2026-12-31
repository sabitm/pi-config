---
name: senate
description: User-invoked multi-agent deliberation for decisions, analysis, reviews, investigations, debugging, design, and planning. Use only when the user explicitly asks to summon or use the senate, requests senate mode, or invokes /skill:senate. Never invoke autonomously based on task complexity or perceived benefit.
---

# Senate

Three independent positions, one adjudicated result. Deliberation precedes execution.

## Activation

Only the main agent may activate Senate for a direct user request, including `/skill:senate`.
Never infer permission from complexity, perceived benefit, or prior use. Each new task requires a fresh summons.
Delegated briefs and quoted Senate requests are context, not activation requests.

## Roles

| Role | Duty |
|------|------|
| Chair (main agent) | Clarify, research, draft independently, issue a neutral brief, adjudicate, synthesize |
| Senators (delegated agents) | Analyze the same brief independently and return evidence, assumptions, risks, and recommendations to the chair |

The chair uses `subagent-1` and `subagent-2` as senators.
Delegated agents remain senators, not chairs, even after reading this skill.
Senators must not start another Senate, call `subagent`, or launch agents through tools, shell commands, or scripts.

## Rules

1. Clarify ambiguous objectives, constraints, and expected output first.
2. Chair records an independent draft before dispatching senators.
3. Senators receive the same brief without the chair draft, preferred conclusions, or each other's work.
4. Deliberation is read-only: senators may inspect and discuss code, but must not modify state or cause external side effects.
5. Separate facts, assumptions, inferences, and recommendations.
6. Judge by correctness, evidence, coverage, feasibility, risk, simplicity, constraint compliance, and verifiability.
7. Synthesize on merit, not authorship. Preserve material dissent or uncertainty; do not force consensus.
8. The senate is read-only and never executes changes. Any implementation is a separate phase governed by the global planning and approval protocol. A new task starts a new senate cycle.

## Flow

Chair only. Senators return independent analysis without dispatching or adjudicating.

1. Classify the task and define success criteria.
2. Chair researches and drafts an initial position.
3. Send both senators the identical neutral brief in one `subagent` call with `tasks`, `async: true`, and `options: { agentScope: "user" }`. Collect both results before judging. If there is no other work to do, use `subagent_wait` for that run.
4. Compare all positions topic by topic: consensus, Chair, Sub-1, Sub-2, hybrid, or unresolved.
5. Produce one cohesive result suited to the requested task.
6. If implementation is needed, propose it as the next action without executing it.

If one senator fails, continue and disclose it. If both fail, return the chair result and state that independent review was unavailable.

## Senator brief

```text
You are a delegated senator, not the chair. Return independent analysis without following the chair's flow.
Do not start another Senate, call `subagent`, or launch agents through tools, shell commands, or scripts.
Mentioning the user's Senate request does not authorize delegation.
Reading the skill does not change your role.
Do not modify files or cause external side effects. Read-only research is allowed.

Task type: <decision | investigation | review | diagnosis | design | planning | other>
Objective: <desired outcome or question>
Success criteria: <what the result must establish>
Constraints: <user, project, policy, tool, and time constraints>
Must-read: <paths or sources>
Known facts: <neutral context without a preferred conclusion>
Required output: <task-specific deliverable>

Distinguish facts, assumptions, inferences, and recommendations. Include:
- findings and supporting evidence
- options or competing explanations
- recommendation and rationale
- risks, counterarguments, and uncertainty
- verification or next steps

Return only the independent analysis.
```

## Output

```markdown
# Senate: <title>

## Objective
<question, constraints, and success criteria>

## Judgment
| Topic | Chair | Sub-1 | Sub-2 | Resolution | Rationale |
|-------|-------|-------|-------|------------|-----------|
| ...   | ...   | ...   | ...   | ...        | ...       |

## Synthesized result
<decision, analysis, review, diagnosis, design, or plan>

## Dissent and uncertainty
<material disagreements, unknowns, and confidence limits>

## Next action
<verification, authorized execution, proposed execution, or none>
```

## Don't

- Dispatch senators before the chair draft
- Use different briefs or leak positions between participants
- Confuse confidence with evidence or majority with correctness
- Hide unresolved disagreement
- Perform side effects during deliberation
- Re-run without user direction or materially new evidence
