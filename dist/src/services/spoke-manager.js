'use strict';
const fs = require('fs');
const path = require('path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const CircuitBreaker = require('./circuit-breaker');
const { getRepoRoot } = require('../utils/ase-home');
const { logger } = require('../utils/logger');
const metrics = require('../utils/metrics');
const CONNECT_TIMEOUT_MS = parseInt(process.env.ASE_SPOKE_CONNECT_TIMEOUT_MS || '15000', 10);
const CALL_TIMEOUT_MS = parseInt(process.env.ASE_SPOKE_CALL_TIMEOUT_MS || '30000', 10);
const RESTART_DELAY_MS = parseInt(process.env.ASE_SPOKE_RESTART_DELAY_MS || '5000', 10);
const MAX_RESTART_ATTEMPTS = parseInt(process.env.ASE_SPOKE_MAX_RESTART_ATTEMPTS || '5', 10);
const DEFAULT_IDLE_TIMEOUT_MS = parseInt(process.env.ASE_SPOKE_IDLE_TIMEOUT_MS || '120000', 10);
function withTimeout(promise, ms, label) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`Timed out after ${ms}ms: ${label}`));
        }, ms);
        promise.then((val) => { clearTimeout(timer); resolve(val); }, (err) => { clearTimeout(timer); reject(err); });
    });
}
class SpokeManager {
    constructor(configPath, mockConfig = null) {
        this.spokes = new Map();
        this._restartCounts = new Map();
        this._inFlightStarts = new Map();
        this._idleTimers = new Map();
        this._intentionalCloses = new Set();
        this._breakers = new Map();
        this._repoRoot = getRepoRoot();
        this.configPath = configPath || path.join(this._repoRoot, 'spokes.json');
        this.config = mockConfig || this._loadConfig();
    }
    _loadConfig() {
        try {
            if (fs.existsSync(this.configPath)) {
                const data = fs.readFileSync(this.configPath, 'utf8');
                return JSON.parse(data).spokes || {};
            }
        }
        catch (err) {
            logger.error('SpokeManager', `Failed to load spokes config: ${err.message}`);
        }
        return {};
    }
    getSpokeConfig(name) {
        return this.config[name] || null;
    }
    _getBreaker(name) {
        let breaker = this._breakers.get(name);
        if (!breaker) {
            breaker = new CircuitBreaker({
                failureThreshold: 3,
                recoveryMs: 60_000,
                serviceName: `spoke:${name}`
            });
            this._breakers.set(name, breaker);
        }
        return breaker;
    }
    _clearIdleTimer(name) {
        const existing = this._idleTimers.get(name);
        if (existing) {
            clearTimeout(existing);
            this._idleTimers.delete(name);
        }
    }
    _touchIdleTimer(name) {
        this._clearIdleTimer(name);
        const config = this.config[name];
        if (!config || !config.lazy)
            return;
        const idleMs = typeof config.idleTimeoutMs === 'number'
            ? config.idleTimeoutMs
            : DEFAULT_IDLE_TIMEOUT_MS;
        if (idleMs <= 0)
            return;
        const timer = setTimeout(() => {
            this._closeIdleSpoke(name);
        }, idleMs);
        if (typeof timer.unref === 'function') {
            timer.unref();
        }
        this._idleTimers.set(name, timer);
    }
    _closeIdleSpoke(name) {
        this._clearIdleTimer(name);
        const spoke = this.spokes.get(name);
        if (!spoke)
            return;
        this._intentionalCloses.add(name);
        this.spokes.delete(name);
        try {
            spoke.transport?.close?.();
        }
        catch (_) {
            // ignore transport close errors on idle teardown
        }
        metrics.increment('spoke.idle_closed', { service: name });
        logger.info('SpokeManager', `Spoke '${name}' closed after idle timeout.`);
    }
    async initialize() {
        const eagerEntries = Object.entries(this.config).filter(([, cfg]) => !cfg.lazy);
        const lazyCount = Object.keys(this.config).length - eagerEntries.length;
        const promises = eagerEntries.map(([name, config]) => this._startSpoke(name, config));
        await Promise.allSettled(promises);
        logger.info('SpokeManager', `Initialized ${this.spokes.size} eager spokes (${lazyCount} lazy spokes deferred)`);
    }
    async _ensureSpokeStarted(name) {
        const existing = this.spokes.get(name);
        if (existing && existing.status === 'connected') {
            return existing;
        }
        const config = this.config[name];
        if (!config) {
            throw new Error(`Spoke '${name}' is not connected or doesn't exist.`);
        }
        if (!config.lazy) {
            throw new Error(`Spoke '${name}' is not connected or doesn't exist.`);
        }
        if (this._inFlightStarts.has(name)) {
            await this._inFlightStarts.get(name);
        }
        else {
            const startPromise = this._startSpoke(name, config).finally(() => {
                this._inFlightStarts.delete(name);
            });
            this._inFlightStarts.set(name, startPromise);
            await startPromise;
        }
        const started = this.spokes.get(name);
        if (!started || started.status !== 'connected') {
            throw new Error(`Spoke '${name}' failed to connect.`);
        }
        return started;
    }
    async _startSpoke(name, config) {
        try {
            const transport = this._createTransport(config);
            const client = this._createClient();
            await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, `spoke '${name}' connect (${config.command} ${(config.args || []).join(' ')})`);
            this._intentionalCloses.delete(name);
            this.spokes.set(name, {
                client,
                transport,
                config,
                status: 'connected'
            });
            this._restartCounts.set(name, 0);
            if (config.lazy) {
                this._touchIdleTimer(name);
            }
            logger.info('SpokeManager', `Spoke '${name}' connected successfully.`);
            transport.onClose = () => {
                this._clearIdleTimer(name);
                if (this._intentionalCloses.has(name)) {
                    this._intentionalCloses.delete(name);
                    this.spokes.delete(name);
                    return;
                }
                const attempts = (this._restartCounts.get(name) || 0) + 1;
                this._restartCounts.set(name, attempts);
                this.spokes.delete(name);
                if (attempts > MAX_RESTART_ATTEMPTS) {
                    logger.error('SpokeManager', `Spoke '${name}' disconnected. Max restart attempts (${MAX_RESTART_ATTEMPTS}) reached. Marking as permanently failed.`);
                    this.spokes.set(name, { status: 'failed', config });
                    metrics.increment('spoke.restart_exhausted', { service: name });
                    return;
                }
                if (config.lazy) {
                    logger.warn('SpokeManager', `Lazy spoke '${name}' disconnected; will respawn on next call.`);
                    return;
                }
                const delay = Math.min(RESTART_DELAY_MS * Math.pow(2, attempts - 1), 120000);
                logger.warn('SpokeManager', `Spoke '${name}' disconnected. Restarting in ${delay}ms... (attempt ${attempts}/${MAX_RESTART_ATTEMPTS})`);
                metrics.increment('spoke.restart_attempt', { service: name });
                setTimeout(() => this._startSpoke(name, config), delay);
            };
        }
        catch (err) {
            logger.error('SpokeManager', `Failed to start spoke '${name}': ${err.message}`);
        }
    }
    _filterAndPrefixTools(name, config, rawTools) {
        const allowed = Array.isArray(config?.allowedTools) ? new Set(config.allowedTools) : null;
        return rawTools
            .filter((tool) => !allowed || allowed.has(tool.name))
            .map((tool) => ({
            ...tool,
            name: `${name}__${tool.name}`,
            _originalName: tool.name,
            _spoke: name
        }));
    }
    async listAggregatedTools() {
        const allTools = [];
        // Connected spokes: query live tool descriptors
        for (const [name, spoke] of this.spokes.entries()) {
            if (spoke.status !== 'connected')
                continue;
            try {
                const response = await withTimeout(spoke.client.listTools(), CALL_TIMEOUT_MS, `spoke '${name}' listTools`);
                allTools.push(...this._filterAndPrefixTools(name, spoke.config, response.tools || []));
            }
            catch (err) {
                logger.error('SpokeManager', `Failed to list tools for spoke '${name}': ${err.message}. Marking spoke as degraded.`);
                if (spoke)
                    spoke.status = 'degraded';
            }
        }
        // Disconnected lazy spokes: return declared read-only descriptors without spawning
        for (const [name, config] of Object.entries(this.config)) {
            if (!config.lazy)
                continue;
            const live = this.spokes.get(name);
            if (live && live.status === 'connected')
                continue;
            const declared = Array.isArray(config.declaredTools) ? config.declaredTools : [];
            if (declared.length > 0) {
                allTools.push(...this._filterAndPrefixTools(name, config, declared));
            }
        }
        return allTools;
    }
    async callTool(prefixedName, args) {
        const match = prefixedName.match(/^([a-zA-Z0-9_-]+)__(.+)$/);
        if (!match) {
            throw new Error(`Invalid proxy tool name format: ${prefixedName}`);
        }
        const [, spokeName, originalName] = match;
        const config = this.config[spokeName];
        if (config && Array.isArray(config.allowedTools) && !config.allowedTools.includes(originalName)) {
            throw new Error(`Tool '${originalName}' is not allowed on spoke '${spokeName}' (blocked by read-only allowlist).`);
        }
        const spoke = await this._ensureSpokeStarted(spokeName);
        this._touchIdleTimer(spokeName);
        const breaker = this._getBreaker(spokeName);
        try {
            const result = await breaker.call(() => withTimeout(spoke.client.callTool({ name: originalName, arguments: args }), CALL_TIMEOUT_MS, `spoke '${spokeName}' callTool '${originalName}'`));
            this._touchIdleTimer(spokeName);
            return result;
        }
        catch (err) {
            if (err.message.includes('Timed out')) {
                logger.warn('SpokeManager', `callTool timed out for spoke '${spokeName}' tool '${originalName}'. Marking spoke as degraded.`);
                if (spoke)
                    spoke.status = 'degraded';
            }
            throw new Error(`Spoke '${spokeName}' tool execution failed: ${err.message}`);
        }
    }
    getSpokeClient(name) {
        return this.spokes.get(name)?.client;
    }
    _resolveCommand(command) {
        if (!command || path.isAbsolute(command))
            return command;
        // Resolve relative paths (e.g. node_modules/.bin/api-anything) against repo root
        if (command.includes('/') || command.includes('\\')) {
            return path.resolve(this._repoRoot, command);
        }
        return command;
    }
    _createTransport(config) {
        return new StdioClientTransport({
            command: this._resolveCommand(config.command),
            args: config.args || [],
            env: { ...process.env, ...(config.env || {}) }
        });
    }
    _createClient() {
        return new Client({ name: 'ase-hub-client', version: '1.0.0' }, { capabilities: {} });
    }
    resetSpoke(name) {
        this._restartCounts.set(name, 0);
        const config = this.config[name];
        if (config) {
            logger.info('SpokeManager', `Manually resetting spoke '${name}'`);
            this._startSpoke(name, config);
        }
        else {
            logger.warn('SpokeManager', `Cannot reset spoke '${name}': no configuration found`);
        }
    }
    shutdown() {
        for (const [name, spoke] of this.spokes.entries()) {
            this._clearIdleTimer(name);
            this._intentionalCloses.add(name);
            try {
                spoke.transport?.close?.();
            }
            catch (_) {
                // ignore
            }
        }
        this.spokes.clear();
    }
}
module.exports = SpokeManager;
