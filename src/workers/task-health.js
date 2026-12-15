const settings = require('../config/settings');

const intervals = Object.freeze({
  outbox: settings.runtime.workerPollMs / 1000,
  cleanup_presence: 10,
  recover_leases: 10,
  automatic_community_schedules: 60,
  auto_start_scheduled: 5,
  deadlines: 10,
  expire_approvals: 60,
  reminders: 60,
  reconcile_media: 60,
  cleanup_orphan_assets: 86400,
  cleanup_uploads: settings.runtime.uploadCleanupIntervalSeconds,
  event_bus_health: 10,
});
const WORKER_TASK_NAMES = Object.freeze(Object.keys(intervals));
function taskHealth(rows, now = Date.now() / 1000) {
  const values = new Map(rows.map((row) => [row.name, Number(row.value)]));
  const tasks = WORKER_TASK_NAMES.map((task) => {
    const timestamp = values.get(`worker_${task}_last_success`) ?? 0;
    const age = now - timestamp;
    const limit = Math.max(settings.runtime.workerHealthMaxAgeSeconds, intervals[task] * 3);
    return { task, timestamp, ready: timestamp > 0 && age >= -5 && age <= limit };
  });
  return { tasks, ready: tasks.every((item) => item.ready), last: values.get('worker_last_success') ?? 0 };
}
async function loadHealth(prisma) {
  return taskHealth(
    await prisma.$queryRaw`SELECT name,value FROM prayer.metric_counters WHERE name LIKE 'worker%last_success'`,
  );
}
module.exports = { intervals, WORKER_TASK_NAMES, taskHealth, loadHealth };
