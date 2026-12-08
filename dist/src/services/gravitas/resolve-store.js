"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.resolveGravitasStore = resolveGravitasStore;
const gravitas_store_1 = require("./gravitas-store");
function resolveGravitasStore(context) {
    if (context.container.has('GravitasStore')) {
        return context.container.resolve('GravitasStore');
    }
    const orchDb = context.container.resolve('OrchestrationDB');
    const store = new gravitas_store_1.GravitasStore(orchDb.getDB());
    context.container.register('GravitasStore', store);
    return store;
}
