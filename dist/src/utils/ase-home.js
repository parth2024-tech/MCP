"use strict";
/**
 * Shared ASE path & state-directory resolver.
 * Precedence: ASE_HOME -> $XDG_STATE_HOME/ase -> ~/.local/state/ase
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
function getAseHome() {
    if (process.env.ASE_HOME && process.env.ASE_HOME.trim()) {
        return path.resolve(process.env.ASE_HOME.trim());
    }
    if (process.env.XDG_STATE_HOME && process.env.XDG_STATE_HOME.trim()) {
        return path.join(path.resolve(process.env.XDG_STATE_HOME.trim()), 'ase');
    }
    return path.join(os.homedir(), '.local', 'state', 'ase');
}
function getAseLogsDir() {
    return path.join(getAseHome(), 'logs');
}
function getRepoRoot(startDir = __dirname) {
    let cur = path.resolve(startDir);
    for (let i = 0; i < 8; i++) {
        if (fs.existsSync(path.join(cur, 'package.json'))) {
            return cur;
        }
        const parent = path.dirname(cur);
        if (parent === cur)
            break;
        cur = parent;
    }
    return path.resolve(startDir, '../..');
}
module.exports = { getAseHome, getAseLogsDir, getRepoRoot };
