// What a guest is told when their selfie cannot be used, on the page and by email.
const ADVICE = {
  no_face:     "We could not see your face, so please take a new selfie facing the camera in good light.",
  too_small:   "Your face looks very small, so please hold the phone closer and take a new selfie.",
  blurry:      "Your selfie came out blurry, so please hold the phone steady and take a new one.",
  too_dark:    "Your selfie is too dark, so please move to a brighter spot and take a new one.",
  turned_away: "Your face is turned away, so please look straight at the camera and take a new selfie.",
  unreadable:  "We could not open that picture, so please take a new selfie with your camera.",
  // Our fault, not the selfie's.
  technical:   "Something went wrong on our side, not with your selfie, so please send it once more.",
};

const selfieAdvice = (reason) => ADVICE[reason] || ADVICE.no_face;

module.exports = { selfieAdvice };
