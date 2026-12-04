// Wires collection together (E4-16): the scheduler runs each collector group, the assembler normalizes the
// results into contract samples, and `emit` receives them (the queue, in E5). Shared by the running agent and
// the smoke command.
import type { AgentConfig } from '@smd/api-contracts';
import { SampleAssembler } from './assemble/assembler.js';
import type { Assembled } from './assemble/assembler.js';
import type { Agent } from './lifecycle/agent.js';
import type { Logger } from './logging/types.js';
import { createCollectorTasks } from './scheduler/collector-tasks.js';
import { Scheduler } from './scheduler/scheduler.js';
import type { SchedulerClock } from './scheduler/scheduler.js';

export interface Collection {
  readonly scheduler: Scheduler;
  readonly assembler: SampleAssembler;
}

export function startCollection(options: {
  readonly agent: Agent;
  readonly logger: Logger;
  readonly getConfig: () => AgentConfig;
  readonly emit: (output: Assembled) => void;
  readonly clock?: SchedulerClock;
}): Collection {
  const { agent, logger, getConfig } = options;
  const assembler = new SampleAssembler({
    logger,
    emit: options.emit,
    getTopN: () => getConfig().top_n,
  });
  const scheduler = new Scheduler({
    logger,
    ...(options.clock ? { clock: options.clock } : {}),
  });
  for (const task of createCollectorTasks(agent, getConfig, (group) =>
    assembler.handle(group),
  )) {
    scheduler.add(task);
  }
  scheduler.start();
  agent.onStop(() => scheduler.stop());
  return { scheduler, assembler };
}
