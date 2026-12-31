// open-meteo-key.js — the one place the Open-Meteo Professional key is read.
//
// This repository is public, so the key is never written in a tracked file. It
// comes from .env at the repo root (ignored by git), or the environment:
//
//   OPEN_METEO_API_KEY=...

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ENV_FILE = path.join(__dirname, '..', '.env');

// SHA-256 of the key published in this repo from 2026-04 to 2026-12.
const LEAKED = 'ae62e3e621e14570ea32106d6dbf76cac3e48892555f8d29644187b0f0ba0f75';

module.exports = function openMeteoKey() {
  if (!process.env.OPEN_METEO_API_KEY && fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
  const key = (process.env.OPEN_METEO_API_KEY ?? '').trim();
  if (!key) throw new Error('No Open-Meteo key. Put OPEN_METEO_API_KEY=<your key> in the .env file at the repo root.');
  if (crypto.createHash('sha256').update(key).digest('hex') === LEAKED) {
    throw new Error('This Open-Meteo key was published on GitHub. Ask Open-Meteo for a new one.');
  }
  return key;
};
