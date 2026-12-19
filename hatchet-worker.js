import { startWorker, workflows } from './hatchet.js';
import { closeDb } from './db.js';

const worker = await startWorker();
console.log(`[hatchet] Worker is running. Tasks: ${workflows.map((task) => task.name ?? 'licence-expiry-reminders').join(', ')}`);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await worker.stop().catch(() => {});
    closeDb();
    process.exit(0);
  });
}