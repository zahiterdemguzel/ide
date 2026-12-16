const { on } = require('./on');

// The Cmd+Q double-press guard: main asks the page to show "press again to quit".
module.exports = {
  onQuitWarning: (cb) => on('quit-warning', cb),
};
