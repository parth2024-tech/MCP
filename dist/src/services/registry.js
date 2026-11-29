"use strict";
const fs = require('fs');
const path = require('path');
const { logger } = require('../utils/logger');
class ToolRegistry {
    constructor() {
        this.tools = new Map();
    }
    /**
     * Dynamically loads all tools from the specified directory.
     */
    loadToolsFromDirectory(dirPath, deps = {}) {
        if (!fs.existsSync(dirPath)) {
            throw new Error(`Tool directory not found: ${dirPath}`);
        }
        const files = fs.readdirSync(dirPath);
        for (const file of files) {
            if ((file.endsWith('.js') || file.endsWith('.ts')) && !file.endsWith('.d.ts')) {
                let toolModule = require(path.join(dirPath, file));
                // Handle ES6 default exports
                if (toolModule && toolModule.default) {
                    toolModule = toolModule.default;
                }
                let tool;
                // If it's a class constructor extending BaseTool (we can check if it's a function but not a legacy factory)
                if (typeof toolModule === 'function') {
                    // If the function throws when called without new, it's likely a class
                    try {
                        tool = toolModule(deps);
                    }
                    catch (e) {
                        tool = new toolModule();
                    }
                }
                else {
                    tool = toolModule;
                }
                // It either has a 'handler' (legacy) or 'validateAndExecute' (new BaseTool)
                if (tool && tool.name && (tool.handler || tool.validateAndExecute)) {
                    this.register(tool);
                }
                else {
                    logger.warn('Registry', `Skipping invalid tool file: ${file}`);
                }
            }
        }
    }
    register(tool) {
        const { z } = require('zod');
        // Inject agent_token to all tools except the bootstrap tool register_agent
        const authRequired = process.env.ASE_AUTH_REQUIRED !== 'false';
        if (authRequired && tool.name !== 'register_agent') {
            const tokenField = z
                .string()
                .describe('Signed agent session token required for all tool calls');
            // 1. Inject agent_token into TypeScript Zod schemas (ZodObject or ZodDiscriminatedUnion/ZodUnion)
            let schemaUpdated = false;
            if (tool.schema && typeof tool.schema.extend === 'function') {
                tool.schema = tool.schema.extend({ agent_token: tokenField });
                schemaUpdated = true;
            }
            else if (tool.schema && typeof tool.schema.and === 'function') {
                tool.schema = tool.schema.and(z.object({ agent_token: tokenField }));
                schemaUpdated = true;
            }
            // 2. Inject into plain inputSchema object for legacy JavaScript tools
            const proto = Object.getPrototypeOf(tool);
            const hasInputSchemaGetter = Boolean(proto && Object.getOwnPropertyDescriptor(proto, 'inputSchema')?.get);
            if (!schemaUpdated || !hasInputSchemaGetter) {
                const schemaObj = tool.inputSchema;
                if (schemaObj && typeof schemaObj === 'object' && !Array.isArray(schemaObj.oneOf) && !Array.isArray(schemaObj.allOf)) {
                    if (!schemaObj.properties) {
                        schemaObj.properties = {};
                    }
                    schemaObj.properties.agent_token = {
                        type: 'string',
                        description: 'Signed agent session token required for all tool calls',
                    };
                    if (!Array.isArray(schemaObj.required)) {
                        schemaObj.required = [];
                    }
                    if (!schemaObj.required.includes('agent_token')) {
                        schemaObj.required.push('agent_token');
                    }
                }
            }
        }
        this.tools.set(tool.name, tool);
    }
    get(name) {
        return this.tools.get(name);
    }
    getAll() {
        return Array.from(this.tools.values());
    }
    getSchemas() {
        return this.getAll().map(tool => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema
        }));
    }
}
module.exports = ToolRegistry;
