# Gopo Architecture

## Overview

Gopo is an event-photo delivery platform built as two applications:

- `frontend`: Next.js 16 app-router application for marketing pages, guest registration, guest gallery, admin operations, billing, and superadmin views.
- `backend`: Express + MongoDB API for auth, events, guests, photos, face matching, billing, email, and cleanup.

At runtime, the system connects these services:

- Next.js frontend
- Express API
- MongoDB
- Cloudflare R2 for all pictures (Cloudinary only for older ones, until they expire)
- Razorpay
- Resend
- `@vladmandic/face-api` with TensorFlow node runtime

## High-Level Topology

```text
Browser
  |
  v
Next.js frontend
  |
  v
Express API
  |
  +--> MongoDB
  +--> Cloudflare R2
  +--> Razorpay
  +--> Resend
  +--> Face recognition models / TensorFlow
```

## Frontend Architecture

Base location: `frontend/`

### Main areas

- Public marketing pages: `app/page.js`, `components/landing/*`
- Guest auth and access: `app/login/page.js`, `app/register/page.js`, `app/gallery/page.js`
- Admin workspace: `app/admin/*`
- Superadmin workspace: `app/superadmin/*`
- API/session utilities: `app/utils/api.js`, `app/utils/razorpay.js`

### Frontend responsibilities

- Render landing and static pages
- Collect guest registration input and selfie uploads
- Store auth tokens in `localStorage`
- Call backend APIs for guest/admin/superadmin flows
- Launch Razorpay checkout
- Present upload, quota, gallery, and analytics UI

### Session model

The frontend stores tokens in `localStorage`:

- `authToken`, `authUser`
- `superadminToken`, `superadminUser`

This is simple and works for the current architecture, but it is not hardened like an HTTP-only cookie flow.

## Backend Architecture

Base location: `backend/`

### Layering

- `index.js`: app bootstrap, middleware, route registration, startup tasks
- `routes/`: HTTP route definitions
- `controllers/`: request handling and orchestration
- `models/`: MongoDB schemas via Mongoose
- `services/`: integrations and domain services
- `middleware/`: auth middleware
- `weights/`: face model files

### Registered API domains

- `/api/auth`
- `/api/guests`
- `/api/admin`
- `/api/billing`
- `/api/billing/webhook`
- `/api/superadmin`

## Core Domain Modules

### 1. Auth

Files:

- `backend/controllers/authController.js`
- `backend/middleware/auth.js`

Responsibilities:

- Admin signup and login
- Guest email-based login bootstrap
- Token signing and verification
- Role enforcement

Auth uses a custom HMAC-signed token format, not a JWT library.

### 2. Events

Files:

- `backend/controllers/adminController.js`
- `backend/models/Event.js`

Responsibilities:

- Create admin-owned events
- List events
- Load event details
- Use `Event.code` as the public-facing event identifier

### 3. Guests

Files:

- `backend/controllers/guestController.js`
- `backend/models/Guest.js`

Responsibilities:

- Guest registration by selfie upload
- Face descriptor extraction
- Guest gallery lookup
- Single and ZIP download delivery

### 4. Photos and Matching

Files:

- `backend/models/Photo.js`
- `backend/models/Match.js`
- `backend/services/faceService.js`
- `backend/controllers/adminController.js`

Responsibilities:

- Detect faces in uploaded event photos
- Store photo metadata and face descriptors
- Match photo faces against registered guest descriptors
- Create `Match` documents
- Notify guests when photos are ready

Current implementation note:

- Matching is synchronous inside the upload request path.
- Placeholder job-related files exist, but async job execution is not implemented yet.

### 5. Billing

Files:

- `backend/controllers/billingController.js`
- `backend/services/billingService.js`
- `backend/models/SubscriptionPlan.js`
- `backend/models/AdminSubscription.js`
- `backend/models/AdminUploadUsage.js`
- `backend/models/Payment.js`

Responsibilities:

- Sync default plans
- Create Razorpay orders
- Verify payments
- Activate admin subscriptions
- Enforce upload quota before photo upload

Important scope rule:

- Billing is admin-scoped, not event-scoped.
- One admin subscription controls upload allowance across all events owned by that admin.

### 6. Notifications

Files:

- `backend/services/emailService.js`

Responsibilities:

- Guest onboarding emails
- Photos uploaded notifications
- Photos ready notifications

### 7. Storage Cleanup

Files:

- `backend/services/cleanupService.js`

Responsibilities:

- Delete old event photos from storage and MongoDB references
- Scrub old guest selfie data
- Remove stale download logs

## Request Flow Summary

### Guest registration

```text
Guest scans QR
-> frontend /register?eventId=EVENT_CODE
-> POST /api/guests/register
-> extract face descriptor
-> upload selfie to storage
-> store Guest
-> send onboarding email
```

### Admin upload and matching

```text
Admin selects event
-> uploads event photos
-> backend checks active billing + remaining quota
-> detect faces
-> upload images to storage
-> store Photo docs
-> match against Guest descriptors
-> create Match docs
-> email matched guests
-> increment quota usage
```

### Guest gallery delivery

```text
Guest logs in with email
-> backend resolves Guest by email
-> GET matched photos
-> frontend renders personal gallery
-> guest downloads photo(s)
-> backend records DownloadLog
```

### Billing activation

```text
Admin opens billing page
-> backend returns plans and current status
-> frontend opens Razorpay Checkout
-> backend verifies signature or webhook
-> activate AdminSubscription
-> initialize AdminUploadUsage
```

## Architectural Constraints

- `Event.code` is the public event key used by guest flows.
- Admin pages often use event document `_id` for internal routing.
- Actual media is stored in Cloudflare R2 (`storageService.js`), not MongoDB. `Photo.cloudinaryUrl` holds the URL; ids that start with `r2:` are in R2, others are older pictures on Cloudinary. The bucket is private: `storageService.viewUrl` signs a link for each picture given out, valid for two to three days. Links to organiser avatars and in emails last a week. `storageUsage.js` warns the superadmin from 9 GB; 10 GB are free.
- MongoDB stores references, descriptors, matches, analytics, and billing state.
- Matching depends on face model weights under `backend/weights/`.

## Known Weaknesses

- Synchronous matching will not scale well for large uploads.
- Job infrastructure is not yet implemented, despite placeholder files.
- Guest registration does not strongly validate event existence before insert.
- There are no automated tests.
- Duplicate match creation risk exists if uploads or matching are repeated.
- Frontend default API port and backend default server port must be aligned through environment variables.

## Recommended Next Evolution

1. Introduce proper async job processing for upload, matching, email, and cleanup-heavy tasks.
2. Add schema constraints and indexes for deduplication and integrity.
3. Add explicit validation for all API inputs.
4. Add event lifecycle states such as `draft`, `active`, `matching`, `delivery_live`, `archived`.
5. Add observability for upload jobs, email failures, and matching metrics.

## Face matching (December 2026)

Files: `services/faceEngine.js` (models), `faceWorker.js` (child process), `faceService.js` (calls to it), `faceMatcher.js` (who is in which photo), `matchService.js` (database and emails).

1. **Event photo**: read at up to 3840 px, faces found in the whole image and in overlapping tiles, one 128-number descriptor per face.
2. **Selfie**: turned or very close selfies are handled. Only extreme cases are refused, with a reason the guest sees (`utils/selfieAdvice.js`).
3. **Matching** always covers the whole event. Clear matches are added to the guest's profile, and doubtful faces are judged against that profile. A re-run also withdraws matches that no longer hold.
4. **Emails**: sent when uploads are finished or after 30 minutes. `Match.notifiedAt` records who was told, so a failure is retried.

Measured on 1,944 LFW photos: 200 guests, 844 photos of them, 900 photos of strangers, about 5 in 6 of the photos made small, blurred, dark or badly compressed on purpose.

| | Photos found | Wrong deliveries | Memory for a photo |
|---|---|---|---|
| AuraFace v1 (used for a while in December) | 93.2 % | 5 | 549 MB on a Mac |
| **SFace (now)** | **95.3 %** | **2 (0.25 %)** | 137 MB on Linux |

InsightFace buffalo_s was more accurate still (96.6 % found, 3 wrong, from the selfie alone), but its weights may not be used commercially without a paid licence.

**Memory**: the server has 512 MB. In a Linux container with that limit, 8 photos of 24 megapixels and 8 registrations at once peaked at 383 MB for the API and the face process together. Without the memory settings in `faceService.js` (`MALLOC_*`, `--expose-gc`) and `faceEngine.js` it ran out. With 1 CPU a photo takes about 4 s, with half a CPU about 8 s.

**Trying it out**: `npm run test-faces -- <folder>` prints the similarities between the people in your photos and the peak memory.

LFW is mostly press photos of Western public figures, so real events will differ. Check a real event before changing the values in `faceMatcher.js`. `FACE_MATCH_THRESHOLD` overrides the selfie-only threshold: higher means fewer wrong photos and more missed ones.

Changing the models, the alignment or the detector requires a new `FACE_MODEL` in `faceService.js`, new values in `faceMatcher.js`, then `npm run reembed-faces -- --apply`. Run that on your own computer: it loads the models a second time, which the server has no memory for.
