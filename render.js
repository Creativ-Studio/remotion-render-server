const express = require('express');
const { bundle } = require('@remotion/bundler');
const { renderMedia, selectComposition } = require('@remotion/renderer');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const cors = require('cors');
const { error } = require('console');
const useStore = require('./src/engine/store/use-store.ts');

const app = express();
const PORT = process.env.PORT || 4004;

// Middleware
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Store render jobs in memory (use Redis/database in production)
const renderJobs = new Map();

/**
 * Convert milliseconds to "HH:MM:SS" or "HH:MM:SS.mmm".
 * - Handles negatives (prepends "-").
 * - No 24h wrap: hours can exceed 24.
 * - Rounding controls for whole seconds or sub-second precision.
 */
function formatDuration(ms, opts = {}) {
  const {
    rounding = "floor",
    includeMs = false,
    msDigits = 3,
  } = opts;

  if (!Number.isFinite(ms)) throw new TypeError("ms must be a finite number");

  const sign = ms < 0 ? "-" : "";
  let abs = Math.abs(ms);

  const apply = (n, unit, how) => {
    const q = n / unit;
    if (how === "ceil")  return Math.ceil(q)  * unit;
    if (how === "round") return Math.round(q) * unit;
    return Math.floor(q) * unit;
  };

  if (!includeMs) {
    const rounded = apply(abs, 1000, rounding);
    const totalSec = Math.trunc(rounded / 1000);
    const h = Math.trunc(totalSec / 3600);
    const m = Math.trunc((totalSec % 3600) / 60);
    const s = totalSec % 60;
    return sign + `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  const clampedDigits = Math.max(0, Math.min(3, msDigits));
  const unit = Math.pow(10, 3 - clampedDigits);
  const rounded = apply(abs, unit, rounding);

  const h = Math.trunc(rounded / 3_600_000);
  let rem = rounded % 3_600_000;
  const m = Math.trunc(rem / 60_000); rem %= 60_000;
  const s = Math.trunc(rem / 1_000);  rem %= 1_000;

  if (clampedDigits === 0) {
    return sign + `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  const sub = Math.trunc(rem / unit);
  return (
    sign +
    `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.` +
    String(sub).padStart(clampedDigits, "0")
  );
}

/**
 * Render video function
 */
async function renderVideo(jobId, renderConfig) {
  const job = renderJobs.get(jobId);
  if (!job) throw new Error('Job not found');

  try {
    job.status = 'processing';
    job.progress = 0;
    job.updatedAt = new Date().toISOString();

    const {
      compositionId = 'MyComposition',
      inputProps = {},
      codec = 'h264',
      audioCodec = 'aac',
      audioBitrate = '320k',
      crf
    } = renderConfig;
    // console.log(`Starting render job ${jobId} with config:`, renderConfig);

    const entry = path.join(process.cwd(), "src/index.js");
    
    // Create unique output directory for this job
    const outputDir = path.join(process.cwd(), 'out', jobId);
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    job.message = 'Creating Webpack bundle...';
    console.log(`[${jobId}] Creating a Webpack bundle of the video...`);
    
    const bundleLocation = await bundle({
      entryPoint: entry,
      webpackOverride: (config) => config,
    });

    job.message = 'Bundle created, selecting composition...';
    console.log(`[${jobId}] Webpack bundle created at ${bundleLocation}`);

    const composition = await selectComposition({
      serveUrl: bundleLocation,
      id: compositionId,
      inputProps,
    });

    const outputLocation = path.join(outputDir, `${jobId}.mp4`);
    job.outputPath = outputLocation;
    job.message = 'Rendering video...';
    
    const renderOptions = {
      composition,
      serveUrl: bundleLocation,
      codec,
      outputLocation,
      inputProps,
      audioCodec,
      audioBitrate,
      onProgress: (progress) => {
        job.progress = Math.round(progress.progress * 100);
        job.estimatedTime = progress.renderEstimatedTime ? formatDuration(progress.renderEstimatedTime) : null;
        job.message = `Rendering... ${job.progress}%`;
        job.updatedAt = new Date().toISOString();
        
        console.log(`[${jobId}] Render progress: ${job.progress}%`);
        if (job.estimatedTime) {
          console.log(`[${jobId}] Estimated time: ${job.estimatedTime}`);
        }
      },
    };

    // Add optional parameters if provided
    if (crf !== undefined) renderOptions.crf = crf;

    await renderMedia(renderOptions);
    
    job.status = 'completed';
    job.progress = 100;
    job.message = 'Video rendered successfully';
    job.completedAt = new Date().toISOString();
    job.updatedAt = new Date().toISOString();
    
    console.log(`[${jobId}] Render done! Video saved to: ${outputLocation}`);
    
  } catch (error) {
    job.status = 'failed';
    job.error = error.message;
    job.message = `Rendering failed: ${error.message}`;
    job.updatedAt = new Date().toISOString();
    console.error(`[${jobId}] Error during rendering:`, error);
  }
}

// Routes

/**
 * Health check endpoint
 */
app.get('/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    timestamp: new Date().toISOString(),
    service: 'video-rendering-api'
  });
});

/**
 * Start a new render job
 * POST /render
 * Body: {
 *   compositionId?: string,
 *   inputProps?: object,
 *   codec?: string,
 *   audioCodec?: string,
 *   audioBitrate?: string,
 *   crf?: number,
 *   entryPoint?: string
 * }
 */
app.post('/render', async (req, res) => {
  try {
    const jobId = uuidv4();
    const renderConfig = req.body;
    const {design} = renderConfig;
    // Create job record
    const job = {
      id: jobId,
      status: 'queued',
      progress: 0,
      message: 'Job queued',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      inputProps: design
    };

    renderJobs.set(jobId, job);

    // Start rendering asynchronously
    renderVideo(jobId, {
      inputProps: design
    }).catch(error => {
      console.error(`Failed to process job ${jobId}:`, error);
    });

    res.status(202).json({
      jobId,
      status: 'queued',
      message: 'Render job started',
      statusUrl: `/render/${jobId}`
    });

  } catch (error) {
    console.error('Error starting render job:', error);
    res.status(500).json({ 
      error: 'Internal server error',
      message: error.message 
    });
  }
});

/**
 * Get job status
 * GET /render/:jobId
 */
app.get('/render/:jobId', (req, res) => {
  const { jobId } = req.params;
  const job = renderJobs.get(jobId);

  if (!job) {
    return res.status(404).json({ 
      error: 'Job not found' 
    });
  }

  const response = {
    jobId: job.id,
    status: job.status,
    progress: job.progress,
    message: job.message,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt
  };

  if (job.estimatedTime) {
    response.estimatedTime = job.estimatedTime;
  }

  if (job.completedAt) {
    response.completedAt = job.completedAt;
  }

  if (job.error) {
    response.error = job.error;
  }

  if (job.status === 'completed' && job.outputPath) {
    response.downloadUrl = `/download/${jobId}`;
  }

  res.json(response);
});

/**
 * Download rendered video
 * GET /download/:jobId
 */
app.get('/download/:jobId', (req, res) => {
  const { jobId } = req.params;
  const job = renderJobs.get(jobId);

  if (!job) {
    return res.status(404).json({ 
      error: 'Job not found' 
    });
  }

  if (job.status !== 'completed' || !job.outputPath) {
    return res.status(400).json({ 
      error: 'Video not ready for download' 
    });
  }

  if (!fs.existsSync(job.outputPath)) {
    return res.status(404).json({ 
      error: 'Video file not found' 
    });
  }

  const filename = `video_${jobId}.mp4`;
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  
  const stream = fs.createReadStream(job.outputPath);
  stream.pipe(res);
});

/**
 * List all jobs
 * GET /jobs
 */
app.get('/jobs', (req, res) => {
  const jobs = Array.from(renderJobs.values()).map(job => ({
    jobId: job.id,
    status: job.status,
    progress: job.progress,
    message: job.message,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    downloadUrl: job.status === 'completed' ? `/download/${job.id}` : null
  }));

  res.json({ jobs });
});

/**
 * Delete a job and its associated files
 * DELETE /render/:jobId
 */
app.delete('/render/:jobId', (req, res) => {
  const { jobId } = req.params;
  const job = renderJobs.get(jobId);

  if (!job) {
    return res.status(404).json({ 
      error: 'Job not found' 
    });
  }

  // Delete output directory and files
  const outputDir = path.join(process.cwd(), 'out', jobId);
  if (fs.existsSync(outputDir)) {
    fs.rmSync(outputDir, { recursive: true, force: true });
  }

  // Remove job from memory
  renderJobs.delete(jobId);

  res.json({ 
    message: 'Job deleted successfully',
    jobId 
  });
});

// Error handling middleware
app.use((error, req, res, next) => {
  console.error('Unhandled error:', error);
  res.status(500).json({
    error: 'Internal server error',
    message: error.message
  });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    error: 'Not found',
    message: `Route ${req.method} ${req.path} not found`
  });
});

// Start server
app.listen(PORT, () => {
  console.log(`Video rendering API server running on port ${PORT}`);
  console.log(`Health check: http://localhost:${PORT}/health`);
})
