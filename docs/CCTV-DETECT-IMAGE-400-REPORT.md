# CCTV `/detect-image` 400 Investigation Report

**Date:** 2026-06-07  
**Branch:** `ui-redesign`  
**Status:** Documented — no CCTV code modified

---

## Summary

The `GET /detect-image?type=cctv → 400` observed during Phase 1 verification is **not a YOLO model failure** and **not missing sample images** in the current environment. It was caused by **incorrect direct testing of the Flask endpoint** combined with **Flask service downtime**.

The **production client path** (`GET` Node `:3000/detect-image` → Node `POST`s image to Flask `:5000/detect-image`) is **working correctly** when Flask is running.

---

## Architecture (Two-Hop Pipeline)

```
Browser / CCTV UI
    GET /detect-image?type=cctv          (Node.js :3000)
         │
         ├─ getSampleImagePath()         rotates sample from CCTV/valid/images
         │
         └─ POST /detect-image?type=cctv + multipart image   (Flask :5000)
                │
                └─ YOLO annotate → JPEG response
```

| Layer | File | Role |
|-------|------|------|
| Node proxy | `traffic-backend/server.js` → `handleDetectImage()` | Picks sample image, forwards to Flask |
| Node bridge | `traffic-backend/ai_bridge.js` → `detectImageFromAI()` | Multipart POST to Flask |
| Flask inference | `traffic-backend/ai_api.py` → `detect_image()` | YOLO annotation, returns JPEG |

---

## Root Cause Classification

| Hypothesis | Verdict | Evidence |
|------------|---------|----------|
| **Flask service configuration** | **Partial — service must be running** | Flask was stopped (background task aborted). When down, Node cannot proxy inference. |
| **Missing images** | **Not the cause (current env)** | `CCTV/valid/images` exists with **549** JPEG/PNG files. Node `getSampleImagePath('cctv')` resolves successfully. |
| **YOLO path issue** | **Not the cause** | All three models present: `CCTVLAST.pt`, `LaneMangement.pt`, `Statellite_best.pt`. Flask startup logs: `{cctv: true, lane: true, satellite: true}`. |
| **Environment / test method issue** | **Primary cause of reported 400** | Direct `GET http://127.0.0.1:5000/detect-image?type=cctv` returns `400 {"error":"No image provided"}` — **expected Flask behaviour** (requires POST body or `rtsp_url`). |

---

## Error Matrix

| Request | Condition | HTTP | Body |
|---------|-----------|------|------|
| `GET :5000/detect-image?type=cctv` | No image, no RTSP | **400** | `{"error":"No image provided"}` |
| `GET :3000/detect-image?type=cctv` | Sample dir missing/empty | **400** | `{"error":"No input image available"}` |
| `GET :3000/detect-image?type=cctv` | Flask stopped | **502** | `{"error":"AI detection failed: ..."}` |
| `GET :3000/detect-image?type=cctv` | Flask up + images present | **200** | `image/jpeg` |
| `GET :3000/detect-image?type=lane\|satellite` | Flask up + images present | **200** | `image/jpeg` |

---

## Verification (2026-06-07)

```
Node GET /detect-image?type=cctv      → 200  image/jpeg  (~163 KB)
Node GET /detect-image?type=lane      → 200
Node GET /detect-image?type=satellite → 200
Flask GET /detect-image?type=cctv     → 400  {"error":"No image provided"}  (expected)
Sample dirs: cctv=549, lane=476, satellite=154 files
Models: all 3 .pt files present
```

---

## Recommendations (Future — Not Applied in This Phase)

1. **Health checks** should probe `GET :3000/detect-image?type=cctv`, not Flask directly.
2. **Flask direct GET** is not a valid CCTV test; document as POST-only (or RTSP query param).
3. **Ops runbook:** ensure `ai_api.py` is running on port 5000 before validating CCTV feeds.
4. Optional: add `GET :5000/health` (future phase — not in scope now).

---

## Conclusion

| Category | Result |
|----------|--------|
| Flask service configuration | Service must be running; downtime causes proxy failures |
| Missing images | **Ruled out** — 549 CCTV samples available |
| YOLO path issue | **Ruled out** — models loaded successfully |
| Environment issue | **Confirmed** — direct Flask GET is invalid; Flask was stopped during Phase 1 test |

**CCTV functionality is intact.** No code changes required for this issue.
