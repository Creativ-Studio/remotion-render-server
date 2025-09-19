import { startRenderJob } from "./render";
const express = require('express');
const cors = require('cors');
const morgan = require('morgan');
const path = require('path');
const { z } = require('zod');

// --------------------- Config ---------------------
const PORT = process.env.PORT || 4000;
const PROJECT_ROOT = process.cwd();
const OUT_DIR = process.env.OUT_DIR || path.join(PROJECT_ROOT, 'out');

// --------------------- Express App ---------------------
const app = express();
app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(morgan('tiny'));

// Health
app.get('/health', (_req, res) => {
  res.json({ ok: true, uptime: process.uptime(), outDir: OUT_DIR });
});

// Start a render job
app.post('/render', async (req, res) => {
  try {
    const parsed = RenderOptionsSchema.parse(req.body || {});
    const jobId = await startRenderJob(parsed);
    res.status(202).json({
      jobId,
      status: 'queued',
      statusUrl: `/render/${jobId}/status`,
      downloadUrl: `/render/${jobId}/download`,
      streamUrl: `/render/${jobId}/stream`,
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return res.status(400).json({ error: 'Invalid payload', details: err.issues });
    }
    console.error('Start render error:', err);
    res.status(500).json({ error: err?.message || 'Internal error' });
  }
});

// Polling status
app.get('/render/:id/status', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json({
    id: job.id,
    status: job.status,
    progress: job.progress,
    etaMs: job.etaMs,
    etaFormatted: job.etaMs != null ? formatDuration(job.etaMs, { includeMs: false }) : null,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    outputReady: !!job.outputPath,
    outputName: job.outputPath ? path.basename(job.outputPath) : null,
    error: job.error,
  });
});

// SSE live progress
app.get('/render/:id/stream', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).end();

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });

  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  // Send initial state
  send('status', {
    status: job.status,
    progress: job.progress,
    etaMs: job.etaMs,
    etaFormatted: job.etaMs != null ? formatDuration(job.etaMs) : null,
  });

  const onProgress = (p) => send('progress', {
    progress: p.progress,
    etaMs: p.etaMs,
    etaFormatted: p.etaMs != null ? formatDuration(p.etaMs) : null,
  });
  const onDone = ({ outputPath }) => send('done', { outputName: path.basename(outputPath) });
  const onError = (e) => send('error', e);

  job.emitter.on('progress', onProgress);
  job.emitter.once('done', onDone);
  job.emitter.once('error', onError);

  req.on('close', () => {
    job.emitter.off('progress', onProgress);
  });
});

// Download result
app.get('/render/:id/download', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (job.status !== 'done' || !job.outputPath) {
    return res.status(409).json({ error: 'Not ready' });
  }
  res.download(job.outputPath, path.basename(job.outputPath));
});

// 404 fallback
app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Error handler
app.use((err, _req, res, _next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal error' });
});

app.listen(PORT, () => {
  console.log(`Render API listening on http://localhost:${PORT}`);
});

// -------------------------------------------------------------
// package.json (example)
// {
//   "name": "remotion-render-api",
//   "version": "1.0.0",
//   "private": true,
//   "type": "commonjs",
//   "main": "server.js",
//   "scripts": {
//     "start": "node server.js"
//   },
//   "dependencies": {
//     "@remotion/bundler": "^4.0.0",
//     "@remotion/renderer": "^4.0.0",
//     "cors": "^2.8.5",
//     "express": "^4.19.2",
//     "morgan": "^1.10.0",
//     "p-limit": "^5.0.0",
//     "uuid": "^9.0.1",
//     "zod": "^3.23.0"
//   }
// }

// -------------------------------------------------------------
// .env.example
// PORT=4000
// OUT_DIR=./out
// MAX_CONCURRENCY=2

// -------------------------------------------------------------
// Example request (curl)
// curl -X POST http://localhost:4000/render \\
//   -H 'Content-Type: application/json' \\
//   -d '{
//     "compositionId":"MyComposition",
//     "entry":"src/index.js",
//     "props":{
//       "titleText":"My Awesome Video!",
//       "subtitleText":"Made with Remotion & React",
//       "imageSrc":"image1.png",
//       "videoSrc":"video2.mp4"
//     },
//     "codec":"h264",
//     "audioCodec":"aac",
//     "audioBitrate":"320k"
//   }'

// -------------------------------------------------------------
// Notes
// - Ensure you have a Remotion project and a composition with id `compositionId`.
// - Assets like image1.png or video2.mp4 should be in your Remotion public/ folder.
// - For high-throughput, consider persisting jobs in Redis/Postgres and offloading renders to a worker.
