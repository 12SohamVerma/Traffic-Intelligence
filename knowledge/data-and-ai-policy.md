# Data and AI policy — platform procedure

Platform procedure (draft). Describes system behaviour; adapt to the city's data-governance policy.

## Live versus replay data
LIVE is shown only for data from live camera streams or live GPS. Detections on recorded dataset frames are labelled REPLAY. When nothing has been observed the interface shows "No live data available" instead of a value.

## Simulation results
Every what-if result is labelled SIMULATION. Simulations are deterministic: they use the BPR link-delay function and Highway Capacity Manual incident capacity factors on the currently observed roads. They never generate random numbers.

## Role of the language model
The language model only explains structured evidence. Vehicle counts, percentages, distances, travel times and confidence values come from detectors, routing and deterministic calculations. An explanation that introduces a number not present in the evidence is rejected and replaced by the template explanation.

## Forecast confidence
Forecasts need at least six minutes of contiguous observations and are never made further ahead than the observed history. Confidence is the probability that the actual level falls in the predicted band under the model's own residual error.

## Operator authority
Agents only propose. The coordinator ranks proposals, but any action that would change signals, lanes, closures or corridors is a recommendation that requires operator approval. Voice commands never execute such actions.
