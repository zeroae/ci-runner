'use strict';
// Unpacks a .tar.gz with Node's built-ins alone: AWS's Node.js Lambda image has
// no tar, gzip or unzip. It reads the archives patched-runner/build.sh makes
// (ustar, holding folders and plain files) and refuses anything else.
const fs = require('node:fs');
const path = require('node:path');
const { gunzipSync } = require('node:zlib');

const BLOCK = 512;

function unpack(archive, dir) {
  const tar = gunzipSync(archive);
  const root = path.resolve(dir);
  fs.mkdirSync(root, { recursive: true });
  let at = 0;
  // A block of zeros ends the archive.
  while (tar[at]) {
    const text = (from, length) => tar.toString('utf8', at + from, at + from + length).split('\0')[0];
    const prefix = text(345, 155);
    const name = (prefix && `${prefix}/`) + text(0, 100);
    const mode = parseInt(text(100, 8), 8);
    const size = parseInt(text(124, 12), 8);
    const type = text(156, 1);
    const file = path.resolve(root, name);
    if (file !== root && !file.startsWith(root + path.sep)) throw new Error(`${name} is outside the folder`);
    at += BLOCK;
    if (type === '5') {
      fs.mkdirSync(file, { recursive: true });
    } else if (type === '0') {
      if (at + size > tar.length) throw new Error(`the archive ends early, in ${name}`);
      fs.writeFileSync(file, tar.subarray(at, at + size), { mode });
      at += Math.ceil(size / BLOCK) * BLOCK;
    } else {
      throw new Error(`${name} is neither a file nor a folder (type ${type})`);
    }
  }
  if (at >= tar.length) throw new Error('the archive ends early');
}

module.exports = { unpack };
