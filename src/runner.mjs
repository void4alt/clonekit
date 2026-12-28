import fs from 'node:fs/promises';
import path from 'node:path';
import { cloneSite } from './pipeline.mjs';
import { getJob, updateJob } from './db.mjs';

export function createRunner({ db, dataDir, log = console.log }) {
  const queue = [];
  let running = false;

  async function runJob(jobId) {
    const job = getJob(db, jobId);
    if (!job) return;
    const outDir = path.join(dataDir, 'jobs', jobId);
    const short = jobId.slice(0, 8);
    try {
      updateJob(db, jobId, { status: 'running', stage: 'starting', progress: 2, error: null });
      log(`[${short}] cloning ${job.url}`);
      const hostName = (() => {
        try {
          return new URL(job.url).hostname.replace(/[^a-z0-9.-]/gi, '_');
        } catch {
          return 'site';
        }
      })();
      const zipRootName = `clone-${hostName}-${job.id.slice(0, 6)}`;
      const manifest = await cloneSite({
        url: job.url,
        outDir,
        viewports: job.viewports,
        mode: job.mode,
        headers: job.headers,
        cookies: job.cookies,
        zipRootName,
        log: (msg) => log(`[${short}] ${msg}`),
        onStage: (stage, progress) => {
          updateJob(db, jobId, { stage, progress: Math.max(0, Math.min(100, Math.round(progress))) });
        },
      });
      updateJob(db, jobId, {
        status: 'done',
        stage: 'done',
        progress: 100,
        title: manifest.title || '',
        final_url: manifest.finalUrl,
        stats: manifest.stats,
        manifest,
        error: null,
        finished_at: Date.now(),
      });
      log(`[${short}] done: ${manifest.stats.assets} assets, ${manifest.stats.assetsHuman}`);
    } catch (err) {
      const message = String(err?.message || err).slice(0, 600);
      log(`[${short}] failed: ${message}`);
      updateJob(db, jobId, {
        status: 'error',
        stage: 'error',
        error: message,
        finished_at: Date.now(),
      });
      await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (queue.length) {
        const id = queue.shift();
        await runJob(id);
      }
    } finally {
      running = false;
    }
  }

  return {
    enqueue(jobId) {
      queue.push(jobId);
      drain().catch((err) => log(`runner error: ${err.message}`));
    },
    get pending() {
      return queue.length + (running ? 1 : 0);
    },
  };
}
