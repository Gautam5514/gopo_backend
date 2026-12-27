"use strict";

/**
 * Decides which guests are in which photos. Pure computation: no database, no models.
 *
 * One selfie is a thin description of a person. Faces that clearly match it are
 * therefore added to it, giving each guest a profile in the light and at the
 * angles of the event itself. Faces the selfie alone leaves in doubt are then
 * judged against that profile. A face must still resemble the selfie a little,
 * so a profile can never drift to somebody else.
 */

const EMB_SIZE = 128;

// Cosine similarities for SFace, measured on 1,944 LFW photos (200 guests, 900
// photos of strangers, 5 in 6 photos small, blurred, dark or badly compressed).
// They mean nothing for another model. See ARCHITECTURE.md.
const DEFAULTS = {
    margin:     0.03, // the best guest must beat the next by this much
    sure:       0.48, // clear enough to join the guest's profile…
    sureGap:    0.08, // …if no other guest comes close
    profile:    0.52, // similarity to the profile that settles a doubtful face
    floor:      0.30, // below this similarity to the selfie, never a match
    samePerson: 0.60, // two selfies this alike are one person who registered twice
};

/**
 * Similarity at which the selfie alone is enough. The more guests, the likelier
 * a stranger resembles one of them, so large events are stricter:
 * 10 guests → 0.465, 100 → 0.48, 1000 → 0.50.
 */
const acceptFor = (guestCount) =>
    Number(process.env.FACE_MATCH_THRESHOLD) || 0.465 + 0.005 * Math.log2(Math.max(guestCount, 10) / 10);

const CANDIDATES = 4;       // guests remembered per face
const MAX_PROFILE = 30;     // faces added to one profile

const normalized = (values) => {
    const out = Float32Array.from(values);
    let sum = 0;
    for (let i = 0; i < out.length; i++) sum += out[i] * out[i];
    const norm = Math.sqrt(sum);
    if (norm > 1e-10) for (let i = 0; i < out.length; i++) out[i] /= norm;
    return out;
};

const similarity = (a, b, offset = 0) => {
    let sum = 0;
    for (let i = 0; i < EMB_SIZE; i++) sum += a[i] * b[offset + i];
    return sum;
};

const createMatcher = (guests, options = {}) => {
    const cfg = { ...DEFAULTS, accept: acceptFor(guests.length), ...options };
    const ids = guests.map((g) => g._id.toString());
    // One flat typed array: a large event means billions of multiplications, so
    // the loop over it has to stay tight.
    const selfies = new Float32Array(ids.length * EMB_SIZE);
    guests.forEach((g, i) => selfies.set(normalized(g.faceDescriptor), i * EMB_SIZE));
    const selfieOf = (g) => selfies.subarray(g * EMB_SIZE, (g + 1) * EMB_SIZE);

    const alike = new Map();
    const samePerson = (a, b) => {
        const key = a < b ? a * ids.length + b : b * ids.length + a;
        if (!alike.has(key)) alike.set(key, similarity(selfieOf(a), selfieOf(b)) >= cfg.samePerson);
        return alike.get(key);
    };

    const faces = []; // { photo, vector, near: [{ guest, sim }] best first }

    /** Compare one face with every selfie. The slow part; callers may pause between faces. */
    const addFace = (photo, descriptor) => {
        const vector = normalized(descriptor);
        if (vector.length !== EMB_SIZE) return;
        const near = [];
        for (let g = 0, offset = 0; g < ids.length; g++, offset += EMB_SIZE) {
            const sim = similarity(vector, selfies, offset);
            if (sim < cfg.floor || (near.length === CANDIDATES && sim <= near[CANDIDATES - 1].sim)) continue;
            let at = near.length;
            while (at > 0 && near[at - 1].sim < sim) at--;
            near.splice(at, 0, { guest: g, sim });
            if (near.length > CANDIDATES) near.pop();
        }
        if (near.length) faces.push({ photo, vector, near });
    };

    const buildProfiles = () => {
        const joined = new Map(); // guest → faces that clearly are them
        for (const face of faces) {
            const [best, ...rest] = face.near;
            if (best.sim < cfg.sure) continue;
            const rival = rest.find((c) => !samePerson(best.guest, c.guest));
            if (rival && best.sim - rival.sim < cfg.sureGap) continue;
            for (const c of face.near) {
                if (c !== best && !(c.sim >= cfg.sure && samePerson(best.guest, c.guest))) continue;
                if (!joined.has(c.guest)) joined.set(c.guest, []);
                joined.get(c.guest).push({ face, sim: c.sim });
            }
        }
        const profiles = new Map();
        for (const [guest, members] of joined) {
            const sum = Float32Array.from(selfieOf(guest));
            for (const { face } of members.sort((a, b) => b.sim - a.sim).slice(0, MAX_PROFILE)) {
                for (let i = 0; i < EMB_SIZE; i++) sum[i] += face.vector[i];
            }
            profiles.set(guest, normalized(sum));
        }
        return profiles;
    };

    /** Every (photo, guest) pair, with the similarity that settled it. */
    const results = () => {
        const profiles = buildProfiles();
        const byPhoto = new Map();
        for (const face of faces) {
            const options = face.near.map(({ guest, sim }) => {
                const profile = profiles.get(guest);
                const viaProfile = profile ? similarity(face.vector, profile) : -1;
                const lead = Math.max(sim - cfg.accept, viaProfile - cfg.profile);
                return { guest, lead, confidence: Math.max(sim, viaProfile) };
            }).sort((a, b) => b.lead - a.lead);
            const [best] = options;
            if (best.lead < 0) continue;
            const rival = options.find((o) => o !== best && !samePerson(best.guest, o.guest));
            if (rival && best.lead - rival.lead < cfg.margin) continue; // could be either: show it to neither
            if (!byPhoto.has(face.photo)) byPhoto.set(face.photo, new Map());
            const found = byPhoto.get(face.photo);
            for (const o of options) {
                if (o.lead < 0 || (o !== best && !samePerson(best.guest, o.guest))) continue;
                const id = ids[o.guest];
                if (!(found.get(id) >= o.confidence)) found.set(id, Math.min(1, o.confidence));
            }
        }
        return [...byPhoto].flatMap(([photo, found]) =>
            [...found].map(([guestId, confidence]) => ({ photo, guestId, confidence })));
    };

    return { addFace, results };
};

module.exports = { createMatcher, EMB_SIZE };
