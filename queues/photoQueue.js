const Job = require("../models/Job");

/**
 * Queue one job per photo; the polling worker in jobRunner.js picks them up.
 * All or nothing: a photo without a job would block matching for its event.
 */
const enqueuePhotos = async (photos) => {
    const jobs = photos.map((payload) => new Job({ type: "face_detection", payload }));
    try {
        await Job.insertMany(jobs);
    } catch (error) {
        await Job.deleteMany({ _id: { $in: jobs.map((job) => job._id) } });
        throw error;
    }
};

module.exports = { enqueuePhotos };
