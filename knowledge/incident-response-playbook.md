# Incident response playbook — platform procedure

Platform procedure (draft). Describes system behaviour; replace with the city-approved incident SOP.

## Detection and correlation
Incidents come from operator reports (accident, road closure, hazard, blocked camera) and from AI detections. Observations of the same kind within 350 metres and 15 minutes are merged into one event with an EVT identifier. Confidence combines distinct sources; repeated frames from one camera do not raise it.

## Lifecycle
Every event starts DETECTED and becomes CORRELATED when a second independent source confirms it. Operators move it to INVESTIGATING, then MITIGATING, then RESOLVED. Events nobody is handling resolve automatically after 10 minutes without new evidence; events an operator has taken over are never auto-resolved. Every transition is written to the event timeline and the audit log.

## Priority
Priority is LOW, MEDIUM, HIGH or CRITICAL. It weighs severity, confidence, relevance to an emergency corridor, the number of affected roads and the risk of congestion spreading to nearby roads. Emergency events are never below HIGH.

## Animal on the road
Animal hazards come only from real detections of the lane model with confidence of at least 0.5. The recommended response is to warn approaching drivers and dispatch an animal-control or hazard unit.

## Road closure
A road closure is recorded only from an operator report. Routing excludes routes that pass within 50 metres of an active closure when an alternative exists.
