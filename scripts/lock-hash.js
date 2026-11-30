#!/usr/bin/env node
'use strict';
// Copied from RoeLite's installer-src (scripts/lock-hash.js).
//
// SHA-256 of package-lock.json with the app's own version taken out.
//
// The lockfile carries the app version twice (top level and packages[""]), so a plain hash of it
// changes on every release bump, and every node_modules cache key and install marker built from
// it would miss every release. The dependency tree is the same across a version bump, so it is
// left out; any real dependency change still moves the hash.
//
// Prints the hash, and writes `hash=<hex>` to $GITHUB_OUTPUT when run in Actions (from node, so
// every runner's default shell can call it the same way).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const lock = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package-lock.json'), 'utf8'));
delete lock.version;
if (lock.packages && lock.packages['']) {
  delete lock.packages[''].version;
}
const hash = crypto.createHash('sha256').update(JSON.stringify(lock)).digest('hex');

console.log(hash);
if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `hash=${hash}\n`);
}
