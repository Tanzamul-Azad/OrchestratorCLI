module.exports = function shipping(cents, express=false) { return cents > 5000 ? 0 : (express ? 950 : 495); };
