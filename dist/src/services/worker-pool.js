"use strict";
const path = require('path');
const Piscina = require('piscina');
// Pre-load native addons in main thread to ensure clean symbol registration across worker threads
try {
    require('sharp');
}
catch (_) { }
try {
    require('onnxruntime-node');
}
catch (_) { }
class WorkerPool {
    constructor() {
        const workerFile = path.resolve(__dirname, 'worker.js');
        // Single persistent worker to prevent native onnxruntime-node addon teardown aborts on Node 26
        this.pool = new Piscina({
            filename: workerFile,
            maxThreads: 1,
            minThreads: 1,
            idleTimeout: Infinity
        });
    }
    async generateEmbeddingForeground(text) {
        const buffer = new SharedArrayBuffer(384 * 4);
        await this.pool.run({ type: 'generateEmbedding', payload: { text, buffer } });
        return Array.from(new Float32Array(buffer));
    }
    async generateEmbeddingBackground(text) {
        const buffer = new SharedArrayBuffer(384 * 4);
        await this.pool.run({ type: 'generateEmbedding', payload: { text, buffer } });
        return Array.from(new Float32Array(buffer));
    }
    get stats() {
        return {
            foreground: {
                utilization: this.pool.utilization,
                completed: this.pool.completed
            },
            background: {
                utilization: this.pool.utilization,
                completed: this.pool.completed
            }
        };
    }
}
module.exports = WorkerPool;
