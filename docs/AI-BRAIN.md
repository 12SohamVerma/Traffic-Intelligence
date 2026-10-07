# AI Brain

## Agents (propose only)

| Agent | Input | Typical proposal |
|---|---|---|
| Traffic Control | busiest observed road | signal timing review, congestion alert |
| Emergency Response | GPS/operator emergency vehicles, open corridors | plan/review green corridor |
| Routing | observed roads with score ≥ 0.65 | divert flow |
| Congestion Prediction | prediction service warnings (+15 min) | prepare diversion |
| CCTV Monitoring | camera feed status, counts | restore feed, escalate monitoring |
| Infrastructure Health | Flask/YOLO reachability, detection cache | service recovery |
| Incident Detection | correlated incident/hazard events, saturated lanes | verify / respond |
| Policy & Compliance | all proposals | vetoes (e.g. signal change < 50 % confidence) |
| LLM agent | coordinator output | narration only |

Proposal contract (`agents/agent_types.js`): `action, recommendation, reason, confidence, priority, target, evidence[], expectedImpact, affectedEntities[], sourceChain[]`.

## Coordinator (final authority)

`aggregate → correlate (related EVT events) → detect conflicts (opposing actions on one target) → safety-check → simulate → rank → decide → log → observe outcome`

- **Safety:** actions touching signals, corridors, closures or lanes get `executionMode: recommendation` and `requiresApproval: true` (no controller integration). Proposals without evidence have confidence halved.
- **Simulation:** alternate-route / forecast proposals → diversion scenario; signal proposals → signal-strategy scenario; deltas attached as expected impact.
- **Ranking:** priority weight × confidence × evidence factor × (1 + simulated benefit).
- **Logging:** decisions to SQLite (throttled 60 s per action/target); related events receive a *Decision* timeline entry.
- **Outcomes:** score of the target road 10 min later → improved / unchanged / worsened, labelled "observed, not causal".

## Prediction

`PredictionService.registerModel({ name, method, predict(series, horizons) })` lets a trained model replace the default. Default: Holt linear smoothing over 1-min buckets; ≥ 6 min contiguous history; horizons never exceed observed span. Output per horizon: `predictedLevel, value, lower, upper, probability = P(score ≥ 0.6), confidence = P(actual level in predicted band)`, both from the Gaussian residual error σ = rmse·√h; `factors` list the inputs.

## WHY engine

`root_cause.js` scores candidate causes only on evidence: reported incident (≤ 400 m), hazard (≤ 300 m), lane imbalance, demand surge (z ≥ 2 vs baseline), capacity constraint, upstream spillback, pedestrian activity, active corridor. Returns `primaryCause, contributingCauses, evidence, confidence, affectedEntities, predictedImpact (BPR delay + forecast), recommendedActions, caveats`.

## LLM and RAG

- Providers: `template` (default, deterministic), `openai`, `gemini`, `ollama`. `explainEvidence` sends only the structured WHY packet; replies with numbers not present in the evidence are rejected.
- RAG: `city/knowledge.js` indexes `knowledge/*.md` and `docs/*.md` (BM25). Answers are extractive with `[n]` citations to file and heading. Voice routes policy questions here.

## Voice intents

where am I (Nominatim place hierarchy, fly-to) · what's happening around me · why is traffic bad here · find another route · take me around congestion · fastest hospital route · show nearby incidents · show camera N · show ambulance corridor · why did the AI choose this route · simulate closing this road · policy/procedure questions. Commands to change signals, corridors or closures are refused (`executed: false`).
