import { ToolContext } from '../../core/BaseTool';
import type { BetterSqliteDb } from '../loop/loop-store';
import { GravitasStore } from './gravitas-store';

export function resolveGravitasStore(context: ToolContext): GravitasStore {
  if (context.container.has('GravitasStore')) {
    return context.container.resolve<GravitasStore>('GravitasStore');
  }
  const orchDb = context.container.resolve<{ getDB: () => BetterSqliteDb }>('OrchestrationDB');
  const store = new GravitasStore(orchDb.getDB());
  context.container.register('GravitasStore', store);
  return store;
}
