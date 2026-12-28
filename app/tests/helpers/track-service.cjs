// The track service for job tests: a real review store in a test folder, and detection that finds
// nothing, so a track AI service running on this computer never decides a result.
const path = require("node:path");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../../dist");

function trackServiceMock(dir, detectBeforeTransfer = async () => undefined, connectOcr = async () => undefined) {
  const { TrackReviewStore } = require(path.join(dist, "main/track-review.js"));
  let store;
  return {
    detectBeforeTransfer,
    connectOcr,
    getTrackReviews: () => store ??= new TrackReviewStore(path.join(dir, "track-review.json"), path.join(dir, "track-review-snippets")),
  };
}

module.exports = { trackServiceMock };
