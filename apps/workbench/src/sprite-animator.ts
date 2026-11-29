export interface SpriteFrameRect {
  index: number;
  totalFrames: number;
  col: number;
  row: number;
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

export function computeSpriteFrameRect(params: {
  imageWidth: number;
  imageHeight: number;
  cols: number;
  rows: number;
  frameIndex: number;
}): SpriteFrameRect | null {
  const cols = Math.max(1, Math.min(32, Math.floor(params.cols || 1)));
  const rows = Math.max(1, Math.min(32, Math.floor(params.rows || 1)));
  if (
    params.imageWidth <= 0 || params.imageHeight <= 0 ||
    params.imageWidth % cols !== 0 || params.imageHeight % rows !== 0
  ) return null;
  const totalFrames = cols * rows;
  const normalizedIdx = ((Math.floor(params.frameIndex) % totalFrames) + totalFrames) % totalFrames;
  const col = normalizedIdx % cols;
  const row = Math.floor(normalizedIdx / cols);
  const sw = params.imageWidth / cols;
  const sh = params.imageHeight / rows;
  return {
    index: normalizedIdx,
    totalFrames,
    col,
    row,
    sx: col * sw,
    sy: row * sh,
    sw,
    sh,
  };
}

export function guessSpriteSheetGrid(width: number, height: number): { cols: number; rows: number } {
  if (width <= 0 || height <= 0) return { cols: 1, rows: 1 };
  const ratio = width / height;
  const stripCols = Math.min(16, Math.round(ratio));
  if (ratio >= 3.5 && width % stripCols === 0) return { cols: stripCols, rows: 1 };
  if (ratio >= 1.8 && ratio <= 2.2 && width % 2 === 0) return { cols: 2, rows: 1 };
  if (width >= 256 && width === height && width % 4 === 0) return { cols: 4, rows: 4 };
  if (width >= 128 && width === height && width % 2 === 0) return { cols: 2, rows: 2 };
  return { cols: 1, rows: 1 };
}

export interface SpriteSheetPlayerCallbacks {
  onFrameRendered?: (rect: SpriteFrameRect) => void;
  onInvalidGrid?: (grid: { imageWidth: number; imageHeight: number; cols: number; rows: number }) => void;
  onPlayStateChange?: (playing: boolean) => void;
}

/**
 * Crisp pixel-art sprite sheet animation player for the Assets Lightbox.
 * Always disables image smoothing and cleans up timers deterministically on dispose/close.
 */
export class SpriteSheetPlayer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private img: HTMLImageElement | null = null;
  private cols = 1;
  private rows = 1;
  private fps = 8;
  private frameIndex = 0;
  private frame: SpriteFrameRect | null = null;
  private playing = false;
  private timerId: number | null = null;
  private callbacks: SpriteSheetPlayerCallbacks;

  constructor(canvas: HTMLCanvasElement, callbacks: SpriteSheetPlayerCallbacks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.callbacks = callbacks;
  }

  setImage(img: HTMLImageElement | null, autoGuess = true): { cols: number; rows: number } {
    this.pause();
    this.img = img;
    this.frameIndex = 0;
    if (img && autoGuess && img.naturalWidth > 0 && img.naturalHeight > 0) {
      const guessed = guessSpriteSheetGrid(img.naturalWidth, img.naturalHeight);
      this.cols = guessed.cols;
      this.rows = guessed.rows;
    }
    this.renderCurrentFrame();
    return { cols: this.cols, rows: this.rows };
  }

  setGrid(cols: number, rows: number): void {
    this.cols = Math.max(1, Math.min(32, Math.floor(cols || 1)));
    this.rows = Math.max(1, Math.min(32, Math.floor(rows || 1)));
    this.frameIndex = 0;
    this.renderCurrentFrame();
  }

  setFps(fps: number): void {
    this.fps = Math.max(1, Math.min(30, Math.floor(fps || 8)));
    if (this.playing) {
      this.restartTimer();
    }
  }

  isPlaying(): boolean {
    return this.playing;
  }

  play(): void {
    if (!this.frame || this.playing) return;
    this.playing = true;
    this.restartTimer();
    this.callbacks.onPlayStateChange?.(true);
  }

  pause(): void {
    const wasPlaying = this.playing;
    this.playing = false;
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    if (wasPlaying) this.callbacks.onPlayStateChange?.(false);
  }

  toggle(): void {
    if (this.playing) this.pause();
    else this.play();
  }

  step(delta: number): void {
    if (!this.frame) return;
    this.pause();
    const total = this.cols * this.rows;
    this.frameIndex = (((this.frameIndex + delta) % total) + total) % total;
    this.renderCurrentFrame();
  }

  renderCurrentFrame(): SpriteFrameRect | null {
    this.frame = null;
    const img = this.img;
    const ctx = this.ctx;
    if (!img || !ctx || img.naturalWidth <= 0 || img.naturalHeight <= 0) return null;
    const grid = {
      imageWidth: img.naturalWidth,
      imageHeight: img.naturalHeight,
      cols: this.cols,
      rows: this.rows,
    };
    const rect = computeSpriteFrameRect({ ...grid, frameIndex: this.frameIndex });
    if (!rect) {
      this.pause();
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      this.callbacks.onInvalidGrid?.(grid);
      return null;
    }
    this.frame = rect;
    const maxDisplay = 288;
    const scale = Math.max(1, Math.min(8, Math.floor(maxDisplay / Math.max(rect.sw, rect.sh))));
    const outW = Math.min(512, rect.sw * scale);
    const outH = Math.min(512, rect.sh * scale);
    if (this.canvas.width !== outW || this.canvas.height !== outH) {
      this.canvas.width = outW;
      this.canvas.height = outH;
    }
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, outW, outH);
    ctx.drawImage(img, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, outW, outH);
    this.callbacks.onFrameRendered?.(rect);
    return rect;
  }

  dispose(): void {
    this.pause();
    this.img = null;
    this.frame = null;
    if (this.ctx) {
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
  }

  private restartTimer(): void {
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    const intervalMs = Math.max(33, Math.round(1000 / this.fps));
    this.timerId = window.setInterval(() => {
      if (!this.playing || !this.img) return;
      const total = this.cols * this.rows;
      this.frameIndex = (this.frameIndex + 1) % total;
      this.renderCurrentFrame();
    }, intervalMs);
  }
}
