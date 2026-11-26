'use strict';

// Router input defaults are declarations, not results of upstream capability probes.
function inputModalities(declared = []) {
  return [...new Set(['text', 'image', ...(declared ?? [])])];
}

module.exports = { inputModalities };
