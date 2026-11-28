import { RazerDeviceAnimation } from './animation';
import { KEY_MAPPING_6X22 } from './keymapping';
import { addKeyDownListener } from './keyhook';

/**
 * Software rendered effect which composes multiple layers on top of each
 * other and writes the result as custom frames to the keyboard.
 *
 * The keyboard firmware can only run one hardware effect at a time, so in
 * order to combine e.g. starlight with reactive and ripple all of them have to
 * be rendered in software and blended together.
 */
export class RazerAnimationLayered extends RazerDeviceAnimation {
  constructor(device, featureConfiguration, options) {
    super();

    this.device = device;
    this.nRows = featureConfiguration.rows;
    this.nCols = featureConfiguration.cols;

    const defaults = {
      layers: ['starlight', 'reactive', 'ripple'],
      speed: 'medium',
      // one or more colors, 'random' picks a random color for every star
      starlightColors: [[0xff, 0xff, 0xff]],
      // optional absolute density override (stars per key)
      starlightDensity: null,
      // fraction of stars which become moving meteors with a fading trail
      meteorChance: 0.0,
      meteorTrail: 3,
      // brightness multipliers so overlays can stand out from the starfield
      starBrightness: 1.0,
      meteorBrightness: 1.0,
      // reactive key flash and, unless rippleColor is set, the ripple rings
      accentColor: [0xff, 0xff, 0xff],
      rippleColor: null,
      // subtle ambient pulse below the starlight layer
      breathingColor: [0xff, 0xff, 0xff],
      breathingMin: 0.0,
      breathingMax: 0.0,
      // fixed keys which are always lit, e.g. the LoL QWERDF profile
      highlights: [],
    };
    this.options = Object.assign({}, defaults, options);
    if (this.options.rippleColor == null) {
      this.options.rippleColor = this.options.accentColor;
    }

    this.speed = this.getSpeedConfiguration(this.options.speed);

    // frame rate of the software animation (25 fps, same ballpark as Ripple)
    this.frameMs = 40;

    this.frameInterval = null;
    this.unsubscribeKeyListener = null;

    this.stars = [];
    this.flashes = new Map();
    this.ripples = [];
    this.lastTick = 0;
    this.starSpawnAccumulator = 0;
    this.renderCount = 0;

    // USB writes are expensive (~3ms per row on an Ornata V2), so we only send
    // a few rows per frame and rotate through the matrix. Rows with a fresh
    // key press are sent first so reactive feels immediate.
    this.maxRowsPerFrame = 3;
    this.nextRow = 0;
    this.urgentRows = new Set();
    this.forceAllRows = true;

    this.lastFrames = new Array(this.nRows).fill(null);

    this.keyPositions = [];
    const seen = new Set();
    Object.values(KEY_MAPPING_6X22).forEach(([row, col]) => {
      const key = row + ':' + col;
      if (row < this.nRows && col < this.nCols && !seen.has(key)) {
        seen.add(key);
        this.keyPositions.push([row, col]);
      }
    });

  }

  getSpeedConfiguration(speed) {
    const presets = {
      slow: {
        starLifeMs: 2800,
        starDensity: 0.055,
        rippleSpeed: 12,
        rippleWidth: 1.8,
        rippleLifeMs: 1900,
        reactiveDecayMs: 450,
        breathingPeriodMs: 5600,
      },
      medium: {
        starLifeMs: 1700,
        starDensity: 0.075,
        rippleSpeed: 18,
        rippleWidth: 2.4,
        rippleLifeMs: 1400,
        reactiveDecayMs: 400,
        breathingPeriodMs: 4000,
      },
      fast: {
        starLifeMs: 1000,
        starDensity: 0.1,
        rippleSpeed: 27,
        rippleWidth: 2.4,
        rippleLifeMs: 900,
        reactiveDecayMs: 240,
        breathingPeriodMs: 2600,
      },
    };
    return presets[speed] || presets.medium;
  }

  hasLayer(layer) {
    return this.options.layers.indexOf(layer) !== -1;
  }

  start() {
    this.stop();

    if (!(this.nRows > 0) || !(this.nCols > 0)) {
      console.warn('Layered effect needs a valid rows/cols configuration');
      return;
    }

    this.stars = [];
    this.flashes.clear();
    this.ripples = [];
    this.starSpawnAccumulator = 0;
    this.renderCount = 0;
    this.lastFrames = new Array(this.nRows).fill(null);
    this.urgentRows.clear();
    this.nextRow = 0;
    this.forceAllRows = true;
    this.lastTick = Date.now();
    this.startTime = this.lastTick;

    this.unsubscribeKeyListener = addKeyDownListener((event) => this.onKeyDown(event));

    // Make sure the keyboard is in custom frame mode and that no old frame
    // from a previous effect is still visible.
    this.device.setModeCustom();
    this.render();

    this.frameInterval = setInterval(() => this.render(), this.frameMs);
  }

  stop() {
    clearInterval(this.frameInterval);
    this.frameInterval = null;

    if (this.unsubscribeKeyListener != null) {
      this.unsubscribeKeyListener();
      this.unsubscribeKeyListener = null;
    }

    this.stars = [];
    this.flashes.clear();
    this.ripples = [];
  }

  destroy() {
    this.stop();
  }

  onKeyDown(event) {
    const position = KEY_MAPPING_6X22[event.keycode];
    if (position == null) {
      return;
    }
    const [row, col] = position;
    if (row >= this.nRows || col >= this.nCols) {
      return;
    }

    const now = Date.now();

    if (this.hasLayer('reactive')) {
      this.flashes.set(row + ':' + col, {
        startTime: now,
        color: this.options.accentColor,
      });
    }

    if (this.hasLayer('ripple')) {
      this.ripples.push({
        row,
        col,
        startTime: now,
        color: this.options.rippleColor,
      });
      // Don't let a stuck key or a very fast typist build up an endless queue.
      if (this.ripples.length > 24) {
        this.ripples.shift();
      }
    }
  }

  spawnStar(now) {
    const key = this.keyPositions[Math.floor(Math.random() * this.keyPositions.length)];
    if (key == null) {
      return;
    }

    const colors = this.options.starlightColors;
    let color;
    if (colors.length === 0 || colors[0] === 'random') {
      color = this.randomColor();
    } else {
      color = colors[Math.floor(Math.random() * colors.length)];
    }

    // Slight brightness variation makes the stars look less uniform.
    const peak = 0.65 + Math.random() * 0.35;

    const isMeteor = Math.random() < this.options.meteorChance;
    const direction = isMeteor ? this.randomDirection() : [0, 0];
    const brightness = isMeteor ? this.options.meteorBrightness : this.options.starBrightness;

    this.stars.push({
      row: key[0],
      col: key[1],
      color,
      peak: (isMeteor ? Math.max(peak, 0.85) : peak) * brightness,
      startTime: now,
      duration: this.speed.starLifeMs * (isMeteor ? 0.55 + Math.random() * 0.35 : 0.75 + Math.random() * 0.5),
      meteor: isMeteor,
      directionRow: direction[0],
      directionCol: direction[1],
      // keys per second
      meteorSpeed: 2.5 + Math.random() * 3.5,
      trail: isMeteor ? this.options.meteorTrail : 0,
    });
  }

  randomDirection() {
    // Mostly diagonal/horizontal streaks, avoiding straight vertical drops.
    const directions = [
      [1, 1],
      [1, -1],
      [-1, 1],
      [-1, -1],
      [0, 1],
      [0, -1],
      [1, 0],
      [-1, 0],
    ];
    return directions[Math.floor(Math.random() * directions.length)];
  }

  randomColor() {
    const hue = Math.random() * 360;
    return RazerAnimationLayered.hsvToRgb(hue, 90, 100);
  }

  static hsvToRgb(h, s, v) {
    const saturation = s / 100;
    const value = v / 100;
    const c = value * saturation;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = value - c;
    let rgb;
    if (h < 60) {
      rgb = [c, x, 0];
    } else if (h < 120) {
      rgb = [x, c, 0];
    } else if (h < 180) {
      rgb = [0, c, x];
    } else if (h < 240) {
      rgb = [0, x, c];
    } else if (h < 300) {
      rgb = [x, 0, c];
    } else {
      rgb = [c, 0, x];
    }
    return rgb.map((component) => Math.round((component + m) * 255));
  }

  static starEnvelope(progress) {
    if (progress <= 0 || progress >= 1) {
      return 0;
    }
    // Quick fade in, slow fade out - closer to how the hardware starlight
    // effect looks than a symmetrical sine.
    if (progress < 0.18) {
      return progress / 0.18;
    }
    const fade = (progress - 0.18) / 0.82;
    return Math.pow(1 - fade, 1.7);
  }

  updateLayers(now) {
    const dt = Math.min(now - this.lastTick, 250) / 1000;
    this.lastTick = now;

    // --- starlight -------------------------------------------------------
    const starDensity = this.options.starlightDensity != null
      ? this.options.starlightDensity
      : this.speed.starDensity;
    const maxStars = Math.max(1, Math.round(this.keyPositions.length * starDensity));
    if (this.hasLayer('starlight')) {
      this.stars = this.stars.filter((star) => star.startTime + star.duration > now);

      this.starSpawnAccumulator +=
        dt * (maxStars / (this.speed.starLifeMs / 1000));
      while (this.starSpawnAccumulator >= 1) {
        this.starSpawnAccumulator -= 1;
        if (this.stars.length < maxStars) {
          this.spawnStar(now);
        }
      }
    } else {
      this.stars = [];
    }

    // --- reactive --------------------------------------------------------
    if (this.hasLayer('reactive')) {
      const flashLifetime = this.speed.reactiveDecayMs * 4;
      this.flashes.forEach((flash, key) => {
        if (flash.startTime + flashLifetime < now) {
          this.flashes.delete(key);
        }
      });

      // Rows with a recently pressed key are sent first so the reactive fade
      // looks smooth instead of stepping once per matrix rotation.
      const urgentRows = new Set();
      this.flashes.forEach((flash, key) => {
        if (now - flash.startTime < this.speed.reactiveDecayMs * 3) {
          urgentRows.add(Number(key.split(':')[0]));
        }
      });
      this.urgentRows = urgentRows;
    } else {
      this.flashes.clear();
      this.urgentRows.clear();
    }

    // --- ripple ----------------------------------------------------------
    if (this.hasLayer('ripple')) {
      this.ripples = this.ripples.filter(
        (ripple) => ripple.startTime + this.speed.rippleLifeMs > now,
      );
    } else {
      this.ripples = [];
    }
  }

  render() {
    const now = Date.now();
    this.updateLayers(now);

    const matrix = new Float32Array(this.nRows * this.nCols * 3);

    // Breathing layer: ambient pulse below everything else
    if (this.hasLayer('breathing')) {
      const elapsed = now - this.startTime;
      const phase =
        (Math.sin((elapsed / this.speed.breathingPeriodMs) * Math.PI * 2 - Math.PI / 2) + 1) / 2;
      const intensity =
        this.options.breathingMin +
        (this.options.breathingMax - this.options.breathingMin) * phase;

      if (intensity > 0) {
        this.keyPositions.forEach(([row, col]) => {
          this.addToMatrix(matrix, row, col, this.options.breathingColor, intensity);
        });
      }
    }

    // Highlight layer: fixed keys such as the LoL QWERDF profile
    if (this.hasLayer('highlights')) {
      this.options.highlights.forEach((highlight, index) => {
        if (highlight.row >= this.nRows || highlight.col >= this.nCols) {
          return;
        }
        const pulse = 0.9 + 0.1 * Math.sin((now - this.startTime) / 700 + index * 0.8);
        const intensity = (highlight.intensity != null ? highlight.intensity : 1) * pulse;
        this.addToMatrix(matrix, highlight.row, highlight.col, highlight.color, intensity);
      });
    }

    // Starlight layer (single twinkling stars and meteor streaks)
    this.stars.forEach((star) => {
      const progress = (now - star.startTime) / star.duration;
      const intensity = RazerAnimationLayered.starEnvelope(progress) * star.peak;

      if (!star.meteor) {
        this.addToMatrix(matrix, star.row, star.col, star.color, intensity);
        return;
      }

      const ageSeconds = (now - star.startTime) / 1000;
      const headRow = star.row + star.directionRow * star.meteorSpeed * ageSeconds;
      const headCol = star.col + star.directionCol * star.meteorSpeed * ageSeconds;

      for (let i = 0; i <= star.trail; i++) {
        const row = Math.round(headRow - star.directionRow * i);
        const col = Math.round(headCol - star.directionCol * i);
        if (row < 0 || row >= this.nRows || col < 0 || col >= this.nCols) {
          continue;
        }
        const tailFade = Math.pow(0.55, i);
        this.addToMatrix(matrix, row, col, star.color, intensity * tailFade);
      }
    });

    // Reactive layer: pressed keys fade out exponentially
    if (this.hasLayer('reactive')) {
      this.flashes.forEach((flash, key) => {
        const [row, col] = key.split(':').map(Number);
        const age = now - flash.startTime;
        const intensity = Math.exp(-age / this.speed.reactiveDecayMs);
        this.addToMatrix(matrix, row, col, flash.color, intensity);
      });
    }

    // Ripple layer: expanding rings
    if (this.hasLayer('ripple')) {
      this.ripples.forEach((ripple) => {
        const ageMs = now - ripple.startTime;
        const radius = (ageMs / 1000) * this.speed.rippleSpeed;
        const fade = Math.max(0, 1 - ageMs / this.speed.rippleLifeMs);
        const halfWidth = this.speed.rippleWidth / 2;

        for (let row = 0; row < this.nRows; row++) {
          for (let col = 0; col < this.nCols; col++) {
            const distance = Math.sqrt(
              Math.pow(ripple.row - row, 2) + Math.pow(ripple.col - col, 2),
            );
            const delta = Math.abs(distance - radius);
            if (delta <= halfWidth) {
              const ringIntensity = (1 - delta / halfWidth) * fade * 0.9;
              this.addToMatrix(matrix, row, col, ripple.color, ringIntensity);
            }
          }
        }
      });
    }

    this.writeMatrix(matrix);

    // Some keyboards reset the mode after a while / after sleep. Re-assert it
    // every second or so; it is one tiny control transfer.
    this.renderCount++;
    if (this.renderCount % 25 === 0) {
      this.device.setModeCustom();
    }
  }

  addToMatrix(matrix, row, col, color, intensity) {
    if (intensity <= 0) {
      return;
    }
    const offset = (row * this.nCols + col) * 3;
    matrix[offset] += color[0] * intensity;
    matrix[offset + 1] += color[1] * intensity;
    matrix[offset + 2] += color[2] * intensity;
  }

  buildRowFrame(matrix, row) {
    const frame = new Uint8Array(3 + this.nCols * 3);
    frame[0] = row;
    frame[1] = 0;
    frame[2] = this.nCols - 1;

    for (let col = 0; col < this.nCols; col++) {
      const offset = (row * this.nCols + col) * 3;
      frame[3 + col * 3] = Math.min(255, Math.round(matrix[offset]));
      frame[4 + col * 3] = Math.min(255, Math.round(matrix[offset + 1]));
      frame[5 + col * 3] = Math.min(255, Math.round(matrix[offset + 2]));
    }
    return frame;
  }

  writeMatrix(matrix) {
    const changedRows = new Set();
    const frames = new Array(this.nRows);

    for (let row = 0; row < this.nRows; row++) {
      const frame = this.buildRowFrame(matrix, row);
      frames[row] = frame;
      if (this.forceAllRows || !this.isSameFrame(this.lastFrames[row], frame)) {
        changedRows.add(row);
      }
    }

    // Rows belonging to a key press go first, everything else is refreshed
    // round robin so no row is starved.
    const rowOrder = [];
    for (let i = 0; i < this.nRows; i++) {
      const row = (this.nextRow + i) % this.nRows;
      if (changedRows.has(row) && this.urgentRows.has(row)) {
        rowOrder.push(row);
      }
    }
    for (let i = 0; i < this.nRows; i++) {
      const row = (this.nextRow + i) % this.nRows;
      if (changedRows.has(row) && rowOrder.indexOf(row) === -1) {
        rowOrder.push(row);
      }
    }

    const budget = this.forceAllRows ? this.nRows : this.maxRowsPerFrame;
    const rowsToSend = rowOrder.slice(0, budget);

    rowsToSend.forEach((row) => {
      this.device.setCustomFrame(frames[row]);
      this.lastFrames[row] = frames[row];
      this.urgentRows.delete(row);
    });

    if (rowsToSend.length > 0) {
      this.nextRow = (rowsToSend[rowsToSend.length - 1] + 1) % this.nRows;
    }
    this.forceAllRows = false;
  }

  isSameFrame(previousFrame, frame) {
    if (previousFrame == null || previousFrame.length !== frame.length) {
      return false;
    }
    for (let i = 0; i < frame.length; i++) {
      // ignore 1 step differences, they are invisible and only create USB
      // traffic while colors fade out
      if (Math.abs(previousFrame[i] - frame[i]) > 1) {
        return false;
      }
    }
    return true;
  }
}
