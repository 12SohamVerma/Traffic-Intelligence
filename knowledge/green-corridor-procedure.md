# Emergency green corridor — platform procedure

Platform procedure (draft). Describes system behaviour; replace with the city-approved emergency SOP.

## When a corridor is created
An operator or dispatcher creates a corridor when an ambulance reports its GPS position. The platform selects the destination hospital from OpenStreetMap data (the fastest of the three nearest hospitals unless the operator chooses one), computes the emergency route with OSRM and lists every monitored intersection on the route.

## Corridor states
A corridor moves through DETECTED, ROUTING, PREPARING, SIMULATION and PENDING_APPROVAL. Only an operator or administrator can approve it. After approval it can be published (ACTIVE) and is COMPLETED automatically when the ambulance GPS position is within 100 metres of the destination. Operators may also reject, modify the destination, re-run the simulation or escalate at any time before completion.

## Safety validation before approval
Approval is blocked unless a route was found, the destination is valid, the ambulance GPS position is fresh and no other approved or active corridor uses the same intersection within one minute. Pedestrian activity at an intersection and intersections without live data are reported as warnings that require field confirmation.

## Signal control
This deployment has no traffic-signal controller integration. A corridor never changes a signal. ACTIVE means the corridor plan is published to operators and field units as a recommendation. The platform reports signalsChanged as false unless a registered controller confirms execution.

## Hold timing recommendation
For each monitored intersection the recommended strategy is to hold cross traffic from 15 seconds before the ambulance arrives until 10 seconds after. Holds longer than 30 seconds per intersection violate the platform policy and block approval.
