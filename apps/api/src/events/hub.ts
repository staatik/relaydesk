import { EventEmitter } from 'node:events';

export interface WorkspaceEvent {
  workspaceId: string;
  scope: 'board' | 'case' | 'agents' | 'inbox';
  caseId?: number;
  at: string;
}

export class WorkspaceEventHub {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(1000);
  }

  public publish(
    workspaceId: string,
    scope: WorkspaceEvent['scope'],
    caseId?: number,
  ): void {
    const evt: WorkspaceEvent = {
      workspaceId,
      scope,
      caseId,
      at: new Date().toISOString(),
    };
    this.emitter.emit(`ws:${workspaceId}`, evt);
  }

  public subscribe(
    workspaceId: string,
    listener: (evt: WorkspaceEvent) => void,
  ): () => void {
    const channel = `ws:${workspaceId}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }
}
