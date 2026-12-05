import { spawn } from 'node:child_process';

const MAX_EDGE = 8192;
const MAX_PIXELS = 4096 ** 2;
const MAX_QUEUE = 8;

function renderCommand({ page, fullWidth, fullHeight, rotation, x, y, width, height }) {
  const fields = [page, fullWidth, fullHeight, rotation, x, y, width, height];
  if (!fields.every(value => Number.isSafeInteger(value) && value >= 0)
    || page > 0x7fffffff || rotation > 3 || !width || !height
    || fullWidth > MAX_EDGE || fullHeight > MAX_EDGE
    || x + width > fullWidth || y + height > fullHeight || width * height > MAX_PIXELS) {
    throw new Error('Invalid PDFium render bounds');
  }
  return fields.join(' ') + '\n';
}

class Worker {
  constructor({ executable, library, document, timeout }) {
    this.child = spawn(executable, [library, document], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    this.timeout = timeout;
    this.pid = this.child.pid;
    this.child.on('error', () => this.stop('PDFium worker could not start'));
    this.child.on('exit', () => this.stop('PDFium worker exited'));
    this.child.stdin.on('error', () => this.stop('PDFium worker pipe closed'));
    this.child.stdout.on('end', () => this.stop('Truncated PDFium response'));
    this.child.stdout.on('error', () => this.stop('PDFium worker output closed'));
    this.child.stdout.on('data', chunk => this.receive(chunk));
    this.header = Buffer.alloc(4);
    this.headerLength = 0;
  }

  render(request) {
    return new Promise((resolve, reject) => {
      this.job = {
        resolve,
        reject,
        request,
        offset: 0,
        timeout: setTimeout(() => this.stop('PDFium request timed out'), this.timeout),
      };
      this.writeRequest();
    });
  }

  writeRequest() {
    if (!this.ready || !this.job) return;
    this.child.stdin.write(this.job.request.command);
  }

  receive(chunk) {
    let offset = 0;
    while (offset < chunk.length && !this.dead) {
      if (!this.ready || !this.job?.pixels) {
        const count = Math.min(chunk.length - offset, 4 - this.headerLength);
        chunk.copy(this.header, this.headerLength, offset, offset + count);
        this.headerLength += count;
        offset += count;
        if (this.headerLength < 4) return;
        this.headerLength = 0;

        if (!this.ready) {
          if (this.header.toString('ascii') !== 'PDF1') {
            this.stop('Unexpected PDFium protocol');
            return;
          }
          this.ready = true;
          this.writeRequest();
          continue;
        }
        const length = this.header.readUInt32LE(0);
        if (!this.job || (length && length !== this.job.request.bytes)) {
          this.stop('Unexpected PDFium response size');
          return;
        }
        if (!length) {
          this.finish('PDFium could not render this page');
          continue;
        }
        this.job.pixels = Buffer.allocUnsafe(length);
      }

      const { pixels, offset: written } = this.job;
      const count = Math.min(chunk.length - offset, pixels.length - written);
      chunk.copy(pixels, written, offset, offset + count);
      this.job.offset += count;
      offset += count;
      if (this.job.offset === pixels.length) this.finish();
    }
  }

  finish(error) {
    const job = this.job;
    if (!job) return;
    this.job = null;
    clearTimeout(job.timeout);
    if (error) job.reject(new Error(error));
    else job.resolve({ pixels: job.pixels, workerPid: this.pid });
  }

  stop(reason) {
    if (this.dead) return;
    this.dead = true;
    this.finish(reason);
    this.child.kill();
  }
}

export class PdfiumPool {
  constructor({ slots, executable, library, document, timeout = 5000 }) {
    if (slots !== 1 && slots !== 2) throw new Error('Expected one or two PDFium workers');
    this.options = { executable, library, document, timeout };
    this.workers = Array(slots).fill(null);
    this.queue = [];
  }

  async render(bounds, { signal } = {}) {
    const command = renderCommand(bounds);
    signal?.throwIfAborted();
    if (this.closed || this.queue.length >= MAX_QUEUE) {
      throw new Error('PDFium queue unavailable');
    }
    return new Promise((resolve, reject) => {
      const request = {
        command, bytes: bounds.width * bounds.height * 4, resolve, reject,
        detach: () => signal?.removeEventListener('abort', abort),
      };
      const abort = () => {
        const index = this.queue.indexOf(request);
        if (index < 0) return;
        this.queue.splice(index, 1);
        reject(signal.reason);
      };
      signal?.addEventListener('abort', abort, { once: true });
      this.queue.push(request);
      this.drain();
    });
  }

  drain() {
    for (let index = 0; this.queue.length && index < this.workers.length; index++) {
      const current = this.workers[index];
      if (current?.dead || current?.job) continue;
      const worker = current ?? new Worker(this.options);
      this.workers[index] = worker;
      const request = this.queue.shift();
      request.detach();
      worker.render(request).then(request.resolve, request.reject).finally(() => this.drain());
    }
    if (this.workers.every(worker => worker?.dead)) {
      this.discardQueued('PDFium workers unavailable');
    }
  }

  interrupt() {
    const worker = this.workers.find(candidate => candidate?.job)
      ?? this.workers.find(candidate => candidate && !candidate.dead);
    if (!worker) return false;
    return worker.child.kill();
  }

  discardQueued(reason = 'PDFium render superseded') {
    for (const request of this.queue.splice(0)) {
      request.detach();
      request.reject(new Error(reason));
    }
  }

  close() {
    this.closed = true;
    this.discardQueued();
    for (const worker of this.workers) worker?.stop('PDFium pool closed');
  }
}
