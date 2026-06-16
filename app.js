(function () {
  'use strict';

  /**
   * Minimal DOM builder so history cards can be assembled without innerHTML.
   * @param {string} tag
   * @param {{ class?: string, text?: string, attrs?: Record<string, string>, children?: Array<Node|null> }} [options]
   * @returns {HTMLElement}
   */
  function el(tag, options = {}) {
    const node = document.createElement(tag);
    if (options.class) node.className = options.class;
    if (options.text != null) node.textContent = options.text;
    if (options.attrs) {
      for (const [key, value] of Object.entries(options.attrs)) {
        node.setAttribute(key, value);
      }
    }
    if (options.children) {
      for (const child of options.children) {
        if (child) node.appendChild(child);
      }
    }
    return node;
  }

  /**
   * Report an unexpected error to Sentry if the SDK is present. Expected,
   * by-design failures (e.g. the network errors that happen while wasting
   * data) are intentionally NOT routed here. Telemetry must never throw.
   */
  function captureError(error, context) {
    try {
      if (window.Sentry && typeof window.Sentry.captureException === 'function') {
        window.Sentry.captureException(error, context ? { extra: context } : undefined);
      }
    } catch {
      /* never let telemetry break the app */
    }
  }

  /**
   * Crash-safe localStorage wrapper using a two-phase (staging -> main) commit.
   *
   * Every value is wrapped with a checksum. A write first lands in a staging
   * slot and is read back to confirm it round-tripped; only then is it promoted
   * to the main slot, and the staging slot is cleared. If any step throws (for
   * example, the quota is exceeded), the staging slot is rolled back so the
   * last fully committed copy in the main slot is never disturbed. On read, a
   * slot whose checksum does not match is treated as corrupt and skipped, so we
   * always fall back to the last good copy.
   */
  class TwoPhaseStore {
    #mainKey;
    #stagingKey;

    constructor(namespace) {
      this.#mainKey = `${namespace}:main`;
      this.#stagingKey = `${namespace}:staging`;
    }

    // Fast, non-cryptographic checksum (FNV-1a, 32-bit) returned as hex.
    static #checksum(text) {
      let hash = 0x811c9dc5;
      for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
      }
      return (hash >>> 0).toString(16).padStart(8, '0');
    }

    static #wrap(value) {
      const data = JSON.stringify(value);
      return JSON.stringify({
        checksum: TwoPhaseStore.#checksum(data),
        savedAt: Date.now(),
        data
      });
    }

    static #unwrap(raw) {
      if (!raw) return undefined;

      let envelope;
      try {
        envelope = JSON.parse(raw);
      } catch {
        return undefined;
      }

      if (!envelope || typeof envelope.data !== 'string' || typeof envelope.checksum !== 'string') {
        return undefined;
      }

      if (TwoPhaseStore.#checksum(envelope.data) !== envelope.checksum) {
        return undefined; // corrupted slot
      }

      try {
        return JSON.parse(envelope.data);
      } catch {
        return undefined;
      }
    }

    load(fallback) {
      let value;

      try {
        value = TwoPhaseStore.#unwrap(window.localStorage.getItem(this.#mainKey));
      } catch {
        value = undefined;
      }

      // Main missing or corrupt: try to recover from the staging slot.
      if (value === undefined) {
        try {
          value = TwoPhaseStore.#unwrap(window.localStorage.getItem(this.#stagingKey));
        } catch {
          value = undefined;
        }

        if (value !== undefined) {
          try {
            window.localStorage.setItem(this.#mainKey, TwoPhaseStore.#wrap(value));
          } catch {
            /* best effort */
          }
        }
      }

      // Drop any leftover staging copy now that main is good.
      try {
        window.localStorage.removeItem(this.#stagingKey);
      } catch {
        /* ignore */
      }

      return value === undefined ? fallback : value;
    }

    save(value) {
      const envelope = TwoPhaseStore.#wrap(value);

      try {
        // Phase 1: write to staging and confirm it round-trips.
        window.localStorage.setItem(this.#stagingKey, envelope);
        if (window.localStorage.getItem(this.#stagingKey) !== envelope) {
          throw new Error('Staging write could not be verified');
        }

        // Phase 2: promote to main, then clear staging.
        window.localStorage.setItem(this.#mainKey, envelope);
        window.localStorage.removeItem(this.#stagingKey);
      } catch (error) {
        // Roll back staging so a failed write never leaves a half-written copy.
        // The main slot still holds the previous good commit.
        try {
          window.localStorage.removeItem(this.#stagingKey);
        } catch {
          /* ignore */
        }
        throw error;
      }
    }

    clear() {
      try {
        window.localStorage.removeItem(this.#mainKey);
      } catch {
        /* ignore */
      }
      try {
        window.localStorage.removeItem(this.#stagingKey);
      } catch {
        /* ignore */
      }
    }
  }

  class DataWaster {
    /** @type {boolean} */
    #running = false;

    /** @type {boolean} */
    #isDownloadMode = true;

    /** @type {boolean} */
    #isUploadMode = false;

    /** @type {number} */
    #bytesDownloaded = 0;

    /** @type {number} */
    #bytesUploaded = 0;

    /** @type {number} */
    #startTime = 0;

    /** @type {number} */
    #targetSize = 0;

    /** @type {number} */
    #threadCount = 8;

    /** @type {AbortController[]} */
    #downloadControllers = [];

    /** @type {AbortController[]} */
    #uploadControllers = [];

    /** @type {string} */
    #downloadFile = './data-waste.bin';

    /** @type {string} */
    #uploadEndpoint = './wastebin.html';

    /** @type {number} */
    #MB = 1048576;

    /** @type {number|null} */
    #updateInterval = null;

    /** @type {object} */
    #lang = {};

    /** @type {number} */
    #operationStartTime = 0;

    /** @type {boolean} */
    #firstResponseReceived = false;

    /** @type {object[]} */
    #history = [];

    /** @type {TwoPhaseStore} */
    #store;

    /** @type {boolean} */
    #sessionActive = false;

    /** @type {boolean} */
    #lastRunCompleted = false;

    /** @type {number} */
    #maxRecords = 1000;

    constructor() {
      this.threadCountInput = document.getElementById('threadCount');
      this.threadValueDisplay = document.getElementById('threadValue');
      this.startButton = document.getElementById('startButton');
      this.dataSizeInput = document.getElementById('dataSize');
      this.downloadOption = document.getElementById('downloadOption');
      this.uploadOption = document.getElementById('uploadOption');

      this.totalBytesProcessedElement = document.getElementById('totalBytesProcessed');
      this.bytesDownloadedElement = document.getElementById('bytesDownloaded');
      this.bytesUploadedElement = document.getElementById('bytesUploaded');
      this.totalTransferSpeedElement = document.getElementById('totalTransferSpeed');

      this.downloadProgressBar = document.getElementById('downloadProgress');
      this.uploadProgressBar = document.getElementById('uploadProgress');
      this.statusMessage = document.getElementById('statusMessage');

      this.elapsedTimeElement = document.getElementById('elapsedTime');
      this.startedTimeElement = document.getElementById('startedTime');
      this.finishedTimeElement = document.getElementById('finishedTime');

      this.historyContainer = document.getElementById('historyContainer');
      this.historyCountElement = document.getElementById('historyCount');
      this.historyEmptyElement = document.getElementById('historyEmpty');
      this.clearHistoryButton = document.getElementById('clearHistoryButton');
      this.storageNoteElement = document.getElementById('storageNote');

      // Import / export modal
      this.importExportButton = document.getElementById('importExportButton');
      this.ioModal = document.getElementById('ioModal');
      this.ioExportText = document.getElementById('ioExportText');
      this.ioImportText = document.getElementById('ioImportText');
      this.ioCopyButton = document.getElementById('ioCopyButton');
      this.ioDownloadButton = document.getElementById('ioDownloadButton');
      this.ioPasteButton = document.getElementById('ioPasteButton');
      this.ioFileInput = document.getElementById('ioFileInput');
      this.ioReplaceButton = document.getElementById('ioReplaceButton');
      this.ioMergeButton = document.getElementById('ioMergeButton');
      this.ioStatus = document.getElementById('ioStatus');
      this.ioCloseButtons = document.querySelectorAll('[data-io-close]');

      this.startButton.addEventListener('click', () => this.toggleOperation());
      this.threadCountInput.addEventListener('input', () => this.updateThreadValue());
      this.downloadOption.addEventListener('click', () => this.toggleDownloadOption());
      this.uploadOption.addEventListener('click', () => this.toggleUploadOption());
      this.clearHistoryButton.addEventListener('click', () => this.clearHistory());

      if (this.importExportButton) {
        this.importExportButton.addEventListener('click', () => this.openImportExport());
      }
      this.ioCloseButtons.forEach((btn) => btn.addEventListener('click', () => this.closeImportExport()));
      if (this.ioModal) {
        // Close when the backdrop (the dialog element itself) is clicked.
        this.ioModal.addEventListener('click', (event) => {
          if (event.target === this.ioModal) this.closeImportExport();
        });
      }
      if (this.ioCopyButton) this.ioCopyButton.addEventListener('click', () => this.copyExport());
      if (this.ioDownloadButton) this.ioDownloadButton.addEventListener('click', () => this.downloadExport());
      if (this.ioPasteButton) this.ioPasteButton.addEventListener('click', () => this.pasteImport());
      if (this.ioFileInput) {
        this.ioFileInput.addEventListener('change', (event) => {
          const file = event.target.files && event.target.files[0];
          this.loadImportFromFile(file);
        });
      }
      if (this.ioReplaceButton) this.ioReplaceButton.addEventListener('click', () => this.applyImport('replace'));
      if (this.ioMergeButton) this.ioMergeButton.addEventListener('click', () => this.applyImport('merge'));

      this.#store = new TwoPhaseStore('data-waster:history');
      this.#history = this.#store.load([]);
      if (!Array.isArray(this.#history)) this.#history = [];

      this.updateThreadValue();
      this.updateStartButtonState();

      this.elapsedTimeElement.textContent = this.formatDuration(0);
      this.startedTimeElement.textContent = '—';
      this.finishedTimeElement.textContent = '—';

      this.renderHistory();

      this.loadLanguage().then(() => {
        this.applyLanguage();
        this.renderHistory();
      });
    }

    async loadLanguage() {
      const langCode = navigator.language.startsWith('ko') ? 'ko' : 'en';
      document.documentElement.lang = langCode;

      try {
        const response = await fetch(`./langs-${langCode}.json`);
        if (!response.ok) throw new Error('Failed to load language file');
        this.#lang = await response.json();
      } catch (error) {
        console.error('Error loading language file:', error);
        try {
          const fallbackResponse = await fetch('./langs-en.json');
          this.#lang = await fallbackResponse.json();
        } catch (e) {
          console.error('Could not load fallback language file:', e);
          captureError(e, { where: 'loadLanguage' });
        }
      }
    }

    applyLanguage() {
      const elementsToTranslate = {
        title: 'title',
        desc: 'desc',
        downloadLabel: 'downloadLabel',
        uploadLabel: 'uploadLabel',
        sizeLabel: 'sizeLabel',
        threadLabel: 'threadLabel',
        downloadProgressLabel: 'downloadProgressLabel',
        uploadProgressLabel: 'uploadProgressLabel',
        totalProgressLabel: 'totalProgressLabel',
        totalSpeedLabel: 'totalSpeedLabel',
        toggleHint: 'toggleHint',
        elapsedLabel: 'elapsedLabel',
        startedLabel: 'startedLabel',
        finishedLabel: 'finishedLabel',
        historyTitle: 'historyTitle',
        clearHistoryButton: 'clearHistoryLabel',
        historyEmpty: 'historyEmpty',
        // Import / export modal
        importExportLabel: 'importExportLabel',
        ioModalTitle: 'ioModalTitle',
        ioExportHeading: 'ioExportHeading',
        ioExportHelp: 'ioExportHelp',
        ioCopyLabel: 'ioCopyLabel',
        ioDownloadLabel: 'ioDownloadLabel',
        ioImportHeading: 'ioImportHeading',
        ioImportHelp: 'ioImportHelp',
        ioPasteLabel: 'ioPasteLabel',
        ioFileLabel: 'ioFileLabel',
        ioReplaceLabel: 'ioReplaceLabel',
        ioMergeLabel: 'ioMergeLabel',
        ioCloseLabel: 'ioCloseLabel'
      };

      Object.entries(elementsToTranslate).forEach(([key, id]) => {
        const element = document.getElementById(id);
        if (element && this.#lang[key]) {
          element.textContent = this.#lang[key];
        }
      });

      if (this.ioImportText && this.#lang.ioPlaceholder) {
        this.ioImportText.setAttribute('placeholder', this.#lang.ioPlaceholder);
      }

      if (this.startButton && this.#lang.startButton && !this.#running) {
        this.startButton.textContent = this.#lang.startButton;
      }
    }

    updateThreadValue() {
      this.#threadCount = parseInt(this.threadCountInput.value);
      this.threadValueDisplay.textContent = this.#threadCount;
    }

    updateStartButtonState() {
      const isDownloadActive = this.downloadOption.getAttribute('data-active') === 'true';
      const isUploadActive = this.uploadOption.getAttribute('data-active') === 'true';
      const anySelected = isDownloadActive || isUploadActive;
      this.startButton.disabled = !anySelected;
    }

    toggleOperation() {
      if (this.#running) {
        this.stop();
      } else {
        this.start();
      }
    }

    start() {
      const isDownloadActive = this.downloadOption.getAttribute('data-active') === 'true';
      const isUploadActive = this.uploadOption.getAttribute('data-active') === 'true';

      if (!isDownloadActive && !isUploadActive) {
        this.statusMessage.textContent = 'Please select at least one operation (Download or Upload)';
        this.statusMessage.className = 'text-warning';
        return;
      }

      this.#bytesDownloaded = 0;
      this.#bytesUploaded = 0;
      this.#downloadControllers = [];
      this.#uploadControllers = [];
      this.#firstResponseReceived = false;
      this.#lastRunCompleted = false;
      this.#operationStartTime = Date.now();

      this.#isDownloadMode = isDownloadActive;
      this.#isUploadMode = isUploadActive;
      this.#targetSize = parseInt(this.dataSizeInput.value) * this.#MB;

      const isInfiniteMode = this.#targetSize === 0;

      if (!isInfiniteMode && (isNaN(this.#targetSize) || this.#targetSize < 0)) {
        this.statusMessage.textContent = this.#lang.invalidSizeError || 'Please enter a valid data size greater than 0 MB';
        this.statusMessage.className = 'text-warning';
        return;
      }

      if (isInfiniteMode) {
        this.statusMessage.textContent = 'Running in infinite mode. Data waster will run until manually stopped.';
        this.statusMessage.className = 'text-info';
      } else {
        this.statusMessage.textContent = '';
        this.statusMessage.className = 'text-warning';
      }

      this.startButton.textContent = this.#lang.stopButton || 'Stop';
      this.dataSizeInput.disabled = true;
      this.downloadOption.disabled = true;
      this.uploadOption.disabled = true;
      this.threadCountInput.disabled = true;
      this.#running = true;
      this.#sessionActive = true;
      this.#startTime = Date.now();

      this.startedTimeElement.textContent = this.formatTime(this.#startTime);
      this.finishedTimeElement.textContent = '—';

      this.updateUI();

      this.#updateInterval = setInterval(() => this.updateUI(), 50);

      if (this.#isDownloadMode) {
        this.startDownload();
      }

      if (this.#isUploadMode) {
        this.startUpload();
      }
    }

    stop() {
      const endTime = Date.now();
      const wasActive = this.#sessionActive;

      this.#running = false;
      this.#sessionActive = false;

      this.#downloadControllers.forEach(controller => controller?.abort());
      this.#uploadControllers.forEach(controller => controller?.abort());

      this.startButton.textContent = this.#lang.startButton || 'Start';
      this.dataSizeInput.disabled = false;
      this.downloadOption.disabled = false;
      this.uploadOption.disabled = false;
      this.threadCountInput.disabled = false;

      this.updateUI();

      if (this.#updateInterval) {
        clearInterval(this.#updateInterval);
        this.#updateInterval = null;
      }

      this.finishedTimeElement.textContent = this.formatTime(endTime);

      if (wasActive) {
        this.recordSession(endTime);
      }
    }

    startDownload() {
      const threadsToUse = this.#isUploadMode
        ? Math.max(1, Math.floor(this.#threadCount / 2))
        : this.#threadCount;

      this.getFileSize().then(fileSize => {
        let sizePerThread = Math.ceil(this.#targetSize / threadsToUse);

        if (fileSize > 0 && fileSize < this.#targetSize) {
          sizePerThread = Math.ceil(fileSize / threadsToUse);
        }

        const ranges = Array.from({ length: threadsToUse }, (_, i) => {
          const start = i * sizePerThread;
          const end = Math.min(start + sizePerThread - 1, fileSize > 0 ? fileSize - 1 : this.#targetSize - 1);
          return start < (fileSize > 0 ? fileSize : this.#targetSize) ? { start, end } : null;
        }).filter(Boolean);

        ranges.forEach((range, index) => {
          this.downloadChunk(index, range.start, range.end);
        });
      }).catch(() => {
        const sizePerThread = Math.ceil(this.#targetSize / threadsToUse);

        const ranges = Array.from({ length: threadsToUse }, (_, i) => {
          const start = i * sizePerThread;
          const end = Math.min(start + sizePerThread - 1, this.#targetSize - 1);
          return start < this.#targetSize ? { start, end } : null;
        }).filter(Boolean);

        ranges.forEach((range, index) => {
          this.downloadChunk(index, range.start, range.end);
        });
      });
    }

    async downloadChunk(threadId, start, end) {
      if (!this.#running) return;

      const controller = new AbortController();
      this.#downloadControllers[threadId] = controller;

      while (this.#running && !this.isComplete()) {
        try {
          const url = `${this.#downloadFile}?t=${Date.now()}-${Math.random()}`;

          const response = await fetch(url, {
            headers: {
              'Range': `bytes=${start}-${end}`
            },
            signal: controller.signal
          });

          this.#firstResponseReceived = true;

          if (response.status === 416) {
            console.log(`Range request not satisfiable (file size likely smaller than requested range): ${start}-${end}`);
            this.downloadWithoutRange(threadId);
            return;
          }

          if (!response.ok && response.status !== 206) {
            throw new Error('Range header not supported');
          }

          const reader = response.body.getReader();

          let isDone = false;
          while (this.#running && !this.isComplete() && !isDone) {
            const { done, value } = await reader.read();

            if (done || !this.#running) {
              isDone = true;
              break;
            }

            const remainingNeeded = this.#targetSize - (this.#bytesDownloaded + this.#bytesUploaded);
            const bytesToCount = Math.min(value.length, remainingNeeded);

            this.#bytesDownloaded += bytesToCount;

            if (this.isComplete()) {
              this.completeOperation();
              return;
            }
          }

          if (!this.isComplete() && this.#running) {
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        } catch (error) {
          if (error.name === 'AbortError') {
            return;
          }

          if (error.message && error.message.includes('416')) {
            this.downloadWithoutRange(threadId);
            return;
          }

          if (error.message === 'Range header not supported' && this.#running) {
            this.downloadWithoutRange(threadId);
            return;
          }

          console.warn(`Download error (continuing anyway): ${error.message}`);

          if (this.#running && !this.isComplete()) {
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        }
      }
    }

    async downloadWithoutRange(threadId) {
      if (!this.#running) return;

      const controller = new AbortController();
      this.#downloadControllers[threadId] = controller;

      while (this.#running && !this.isComplete()) {
        try {
          const url = `${this.#downloadFile}?t=${Date.now()}-${Math.random()}`;

          const response = await fetch(url, {
            signal: controller.signal
          });

          this.#firstResponseReceived = true;
          const reader = response.body.getReader();

          let isDone = false;
          while (this.#running && !isDone) {
            const { done, value } = await reader.read();

            if (done) {
              isDone = true;
              break;
            }

            if (!this.#running) break;

            const remainingNeeded = this.#targetSize - (this.#bytesDownloaded + this.#bytesUploaded);
            const bytesToCount = Math.min(value.length, remainingNeeded);

            this.#bytesDownloaded += bytesToCount;

            if (this.isComplete()) {
              this.completeOperation();
              return;
            }
          }

          if (this.#running && !this.isComplete()) {
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        } catch (error) {
          if (error.name !== 'AbortError' && this.#running) {
            console.warn(`Download error (continuing anyway): ${error.message}`);
          }

          if (this.#running && !this.isComplete() && error.name !== 'AbortError') {
            await new Promise(resolve => setTimeout(resolve, 500));
          } else if (error.name === 'AbortError') {
            return;
          }
        }
      }
    }

    startUpload() {
      const threadsToUse = this.#isDownloadMode
        ? Math.max(1, Math.floor(this.#threadCount / 2))
        : this.#threadCount;

      // Upload threads share the global byte counter and stop as soon as the
      // target is reached (or run until stopped in infinite mode), so we simply
      // start the threads — there is no meaningful per-thread size to assign.
      for (let i = 0; i < threadsToUse; i++) {
        this.uploadChunk(i);
      }
    }

    async uploadChunk(threadId) {
      if (!this.#running) return;

      const controller = new AbortController();
      this.#uploadControllers[threadId] = controller;

      while (this.#running && !this.isComplete()) {
        try {
          const queryParamData = this.generateRandomString(4000);

          const randomHeaders = {};
          let headerBytesTotal = 0;

          for (let i = 0; i < 16; i++) {
            const headerName = `X-Random-${this.generateRandomString(10)}`;
            const headerValue = this.generateRandomString(4000);
            randomHeaders[headerName] = headerValue;
            headerBytesTotal += headerName.length + 2 + headerValue.length;
          }

          const totalTransferSize = queryParamData.length + headerBytesTotal;
          const url = `${this.#uploadEndpoint}?waste=${queryParamData}`;

          try {
            await fetch(url, {
              method: 'GET',
              headers: randomHeaders,
              signal: controller.signal
            });
          } catch (fetchError) {
            if (fetchError.name === 'AbortError') {
              return;
            }
            const errorMsg = fetchError.message || '';
            if (!(errorMsg.includes('CORS') ||
                  errorMsg.includes('NetworkError') ||
                  errorMsg.includes('ERR_HTTP2_PROTOCOL_ERROR') ||
                  errorMsg.includes('Failed to fetch'))) {
              console.warn(`Upload error (continuing anyway): ${errorMsg}`);
            }
          }

          this.#firstResponseReceived = true;

          // Count only up to the remaining target so the total lands exactly on
          // it (infinite mode keeps counting every byte). This is what stops an
          // upload-only run from overshooting and never finishing.
          const bytesToCount = this.#targetSize === 0
            ? totalTransferSize
            : Math.min(totalTransferSize, Math.max(0, this.#targetSize - (this.#bytesDownloaded + this.#bytesUploaded)));

          this.#bytesUploaded += bytesToCount;

          if (this.isComplete()) {
            this.completeOperation();
            return;
          }
        } catch (error) {
          if (error.name === 'AbortError') {
            return;
          }

          console.warn(`Error in upload thread ${threadId}: ${error.message}`);
          captureError(error, { where: 'uploadChunk', threadId });
        }

        if (this.#running && !this.isComplete()) {
          await new Promise(resolve => setTimeout(resolve, 30));
        }
      }
    }

    generateRandomString(length) {
      const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
      let result = '';

      const randomValues = new Uint32Array(length);
      window.crypto.getRandomValues(randomValues);

      for (let i = 0; i < length; i++) {
        result += characters.charAt(randomValues[i] % characters.length);
      }

      return result;
    }

    isComplete() {
      if (this.#targetSize === 0) return false;
      return (this.#bytesDownloaded + this.#bytesUploaded) >= this.#targetSize;
    }

    completeOperation() {
      if (this.#running) {
        if (this.#targetSize > 0) {
          const totalBytes = this.#bytesDownloaded + this.#bytesUploaded;
          if (Math.abs(this.#targetSize - totalBytes) < this.#MB / 100) {
            if (this.#isDownloadMode && this.#isUploadMode) {
              const downloadRatio = this.#bytesDownloaded / totalBytes;
              const uploadRatio = this.#bytesUploaded / totalBytes;
              this.#bytesDownloaded = this.#targetSize * downloadRatio;
              this.#bytesUploaded = this.#targetSize * uploadRatio;
            } else if (this.#isDownloadMode) {
              this.#bytesDownloaded = this.#targetSize;
            } else if (this.#isUploadMode) {
              this.#bytesUploaded = this.#targetSize;
            }
          }
        }

        this.#lastRunCompleted = true;
        this.stop();

        this.updateUI();

        const message = this.#lang.completionMessage || 'Completed {mode} of {size} MB';
        const modes = [];
        if (this.#bytesDownloaded > 0) modes.push('download');
        if (this.#bytesUploaded > 0) modes.push('upload');
        const mode = modes.join(' and ');
        const size = (this.#targetSize / this.#MB).toFixed(2);

        this.statusMessage.textContent = message
          .replace('{mode}', mode)
          .replace('{size}', size);
        this.statusMessage.className = 'text-success';
      }
    }

    updateUI() {
      const totalBytes = this.#bytesDownloaded + this.#bytesUploaded;

      let downloadPercent = 0;
      let uploadPercent = 0;

      if (this.#targetSize > 0) {
        if (!this.#running && totalBytes >= this.#targetSize * 0.99) {
          downloadPercent = this.#isDownloadMode ? 100 : 0;
          uploadPercent = this.#isUploadMode ? 100 : 0;
        } else {
          downloadPercent = (this.#bytesDownloaded / this.#targetSize) * 100;
          uploadPercent = (this.#bytesUploaded / this.#targetSize) * 100;
        }
      } else if (this.#running) {
        const cyclePosition = (Date.now() % 5000) / 5000;
        const pulseValue = 40 * Math.sin(cyclePosition * Math.PI * 2) + 50;

        if (this.#isDownloadMode && this.#isUploadMode) {
          downloadPercent = this.#bytesDownloaded > 0 ? pulseValue / 2 : 0;
          uploadPercent = this.#bytesUploaded > 0 ? pulseValue / 2 : 0;
        } else if (this.#isDownloadMode) {
          downloadPercent = pulseValue;
        } else if (this.#isUploadMode) {
          uploadPercent = pulseValue;
        }
      }

      const elapsedSeconds = (Date.now() - this.#startTime) / 1000;
      const speedMbps = elapsedSeconds > 0 ? (totalBytes / this.#MB) / elapsedSeconds : 0;

      this.totalBytesProcessedElement.textContent = (totalBytes / this.#MB).toFixed(2);
      this.bytesDownloadedElement.textContent = (this.#bytesDownloaded / this.#MB).toFixed(2);
      this.bytesUploadedElement.textContent = (this.#bytesUploaded / this.#MB).toFixed(2);
      this.totalTransferSpeedElement.textContent = speedMbps.toFixed(2);

      const elapsedMs = this.#startTime > 0 ? (Date.now() - this.#startTime) : 0;
      this.elapsedTimeElement.textContent = this.formatDuration(elapsedMs);

      const safeDownloadPercent = Math.min(100, downloadPercent);
      const safeUploadPercent = Math.min(100, uploadPercent);

      this.downloadProgressBar.parentElement.style.width = `${safeDownloadPercent}%`;
      this.uploadProgressBar.parentElement.style.width = `${safeUploadPercent}%`;

      this.downloadProgressBar.parentElement.setAttribute('aria-valuenow', safeDownloadPercent.toFixed(1));
      this.uploadProgressBar.parentElement.setAttribute('aria-valuenow', safeUploadPercent.toFixed(1));

      const timeSinceStart = Date.now() - this.#operationStartTime;
      const shouldShowWarning = this.#running &&
                               speedMbps < 1 &&
                               timeSinceStart > 30000 &&
                               this.#firstResponseReceived &&
                               this.#targetSize !== 0;

      if (shouldShowWarning) {
        this.statusMessage.textContent = this.#lang.slowNetworkWarning ||
          'Your network is not fast enough to efficiently waste your data.';
        this.statusMessage.className = 'text-warning';
      } else if (this.#running && this.statusMessage.textContent === this.#lang.slowNetworkWarning) {
        this.statusMessage.textContent = '';
      }
    }

    toggleDownloadOption() {
      const isActive = this.downloadOption.getAttribute('data-active') === 'true';
      this.downloadOption.setAttribute('data-active', (!isActive).toString());

      if (!isActive) {
        this.downloadOption.classList.add('active');
      } else {
        this.downloadOption.classList.remove('active');
      }

      this.updateStartButtonState();
    }

    toggleUploadOption() {
      const isActive = this.uploadOption.getAttribute('data-active') === 'true';
      this.uploadOption.setAttribute('data-active', (!isActive).toString());

      if (!isActive) {
        this.uploadOption.classList.add('active');
      } else {
        this.uploadOption.classList.remove('active');
      }

      this.updateStartButtonState();
    }

    async getFileSize() {
      try {
        const response = await fetch(this.#downloadFile, {
          method: 'HEAD',
          cache: 'no-cache'
        });

        if (!response.ok) return 0;

        const contentLength = response.headers.get('Content-Length');
        return contentLength ? parseInt(contentLength) : 0;
      } catch (error) {
        console.warn('Could not determine file size:', error);
        return 0;
      }
    }

    // ── Session history ──────────────────────────────────────────────────────

    recordSession(endTime) {
      const totalBytes = this.#bytesDownloaded + this.#bytesUploaded;
      const durationMs = Math.max(0, endTime - this.#startTime);
      const durationSeconds = durationMs / 1000;
      const avgSpeedMBps = durationSeconds > 0 ? (totalBytes / this.#MB) / durationSeconds : 0;

      const record = {
        startedAt: this.#startTime,
        endedAt: endTime,
        durationMs,
        download: this.#isDownloadMode,
        upload: this.#isUploadMode,
        infinite: this.#targetSize === 0,
        targetMB: this.#targetSize / this.#MB,
        totalMB: totalBytes / this.#MB,
        downloadedMB: this.#bytesDownloaded / this.#MB,
        uploadedMB: this.#bytesUploaded / this.#MB,
        avgSpeedMBps,
        threads: this.#threadCount,
        completed: this.#lastRunCompleted
      };

      this.#lastRunCompleted = false;

      this.#history.unshift(record);
      if (this.#history.length > this.#maxRecords) {
        this.#history.length = this.#maxRecords;
      }

      this.persistHistory();
      this.renderHistory();
    }

    // Detect "storage is full" failures across browsers.
    static #isQuotaError(error) {
      if (!error) return false;
      if (typeof DOMException !== 'undefined' && error instanceof DOMException) {
        return error.name === 'QuotaExceededError' ||
               error.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
               error.code === 22 ||
               error.code === 1014;
      }
      return /quota/i.test(error.name || '') || /quota/i.test(error.message || '');
    }

    #setStorageNote(message) {
      if (this.storageNoteElement) this.storageNoteElement.textContent = message || '';
    }

    persistHistory() {
      try {
        this.#store.save(this.#history);
        this.#setStorageNote('');
        return;
      } catch (error) {
        if (!DataWaster.#isQuotaError(error)) {
          console.warn('Could not save test history:', error);
          captureError(error, { where: 'persistHistory' });
          this.#setStorageNote(this.#lang.storageUnavailable ||
            'History could not be saved — storage may be full or disabled. Results will be lost on refresh.');
          return;
        }
      }

      // Storage is full: drop the oldest records (kept at the tail) and retry,
      // so at least the most recent results are preserved.
      while (this.#history.length > 0) {
        this.#history.pop();
        try {
          this.#store.save(this.#history);
          this.#setStorageNote(this.#history.length > 0
            ? (this.#lang.storageTrimmed ||
                'Storage was full — older results were removed so the latest ones could be saved.')
            : (this.#lang.storageFull ||
                'Storage is full — the latest result could not be saved.'));
          return;
        } catch (error) {
          if (!DataWaster.#isQuotaError(error)) {
            console.warn('Could not save test history:', error);
            captureError(error, { where: 'persistHistory:trim' });
            this.#setStorageNote(this.#lang.storageUnavailable ||
              'History could not be saved — storage may be full or disabled. Results will be lost on refresh.');
            return;
          }
          // Still over quota: keep trimming.
        }
      }

      this.#setStorageNote(this.#lang.storageFull ||
        'Storage is full — the latest result could not be saved.');
    }

    clearHistory() {
      if (this.#history.length > 0) {
        const message = this.#lang.clearConfirm || 'Clear all recorded history? This cannot be undone.';
        if (!window.confirm(message)) return;
      }

      this.#history = [];
      this.#store.clear();
      this.#setStorageNote('');
      this.renderHistory();
    }

    renderHistory() {
      if (!this.historyContainer) return;

      if (this.historyCountElement) {
        this.historyCountElement.textContent = String(this.#history.length);
      }

      if (this.historyEmptyElement) {
        this.historyEmptyElement.style.display = this.#history.length === 0 ? '' : 'none';
      }

      const fragment = document.createDocumentFragment();
      for (const record of this.#history) {
        fragment.appendChild(this.buildHistoryCard(record));
      }

      this.historyContainer.replaceChildren(fragment);
    }

    buildHistoryCard(record) {
      const lang = this.#lang;

      const startedAt = Number(record.startedAt) || Date.now();
      const durationMs = Number(record.durationMs) || 0;
      const totalMB = Number(record.totalMB) || 0;
      const downloadedMB = Number(record.downloadedMB) || 0;
      const uploadedMB = Number(record.uploadedMB) || 0;
      const avgSpeedMBps = Number(record.avgSpeedMBps) || 0;
      const threads = Number(record.threads) || 0;
      const targetMB = Number(record.targetMB) || 0;
      const infinite = Boolean(record.infinite);
      const isDownload = Boolean(record.download);
      const isUpload = Boolean(record.upload);
      const completed = Boolean(record.completed);

      const downloadText = lang.downloadLabel || 'Download';
      const uploadText = lang.uploadLabel || 'Upload';

      let modeText;
      let modeClass;
      if (isDownload && isUpload) {
        modeText = `${downloadText} + ${uploadText}`;
        modeClass = 'text-bg-info';
      } else if (isUpload) {
        modeText = uploadText;
        modeClass = 'text-bg-success';
      } else if (isDownload) {
        modeText = downloadText;
        modeClass = 'text-bg-primary';
      } else {
        modeText = '—';
        modeClass = 'text-bg-secondary';
      }

      const statusText = completed
        ? (lang.statusCompleted || 'Completed')
        : (lang.statusStopped || 'Stopped');
      const statusClass = completed ? 'text-bg-success' : 'text-bg-secondary';

      const header = el('div', {
        class: 'd-flex justify-content-between align-items-start gap-2 mb-2',
        children: [
          el('span', { class: `badge ${modeClass}`, text: modeText }),
          el('span', { class: `badge ${statusClass}`, text: statusText })
        ]
      });

      const when = el('div', {
        class: 'text-body-secondary small mb-2',
        text: this.formatDateTime(startedAt)
      });

      const stats = el('div', {
        class: 'row g-2 small mb-0',
        children: [
          this.buildStat(lang.cardDuration || 'Duration', this.formatDuration(durationMs)),
          this.buildStat(lang.cardAvgSpeed || 'Avg speed', `${avgSpeedMBps.toFixed(2)} MB/s`),
          this.buildStat(lang.cardTotal || 'Total', `${totalMB.toFixed(2)} MB`),
          this.buildStat(lang.cardTarget || 'Target', infinite ? '∞' : `${Math.round(targetMB).toLocaleString()} MB`),
          this.buildStat(`↓ ${lang.cardDownloaded || 'Downloaded'}`, `${downloadedMB.toFixed(2)} MB`),
          this.buildStat(`↑ ${lang.cardUploaded || 'Uploaded'}`, `${uploadedMB.toFixed(2)} MB`),
          this.buildStat(lang.cardConnections || 'Connections', String(threads))
        ]
      });

      const body = el('div', { class: 'card-body', children: [header, when, stats] });
      const card = el('div', { class: 'card h-100 shadow-sm', children: [body] });
      return el('div', { class: 'col', children: [card] });
    }

    buildStat(label, value) {
      return el('div', {
        class: 'col-6',
        children: [
          el('div', { class: 'text-body-secondary', text: label }),
          el('div', { class: 'fw-semibold text-truncate', text: value, attrs: { title: value } })
        ]
      });
    }

    // ── Import / export ────────────────────────────────────────────────────

    #exportPayload() {
      return {
        format: 'data-waster-history',
        version: 1,
        exportedAt: Date.now(),
        count: this.#history.length,
        records: this.#history
      };
    }

    exportHistoryText() {
      return JSON.stringify(this.#exportPayload(), null, 2);
    }

    setIoStatus(message, kind) {
      if (!this.ioStatus) return;
      this.ioStatus.textContent = message || '';
      const tone = kind === 'success'
        ? 'text-success'
        : kind === 'warning'
          ? 'text-warning'
          : 'text-body-secondary';
      this.ioStatus.className = message ? `small mb-0 ${tone}` : 'small mb-0';
    }

    openImportExport() {
      if (!this.ioModal) return;

      if (this.ioExportText) this.ioExportText.value = this.exportHistoryText();
      if (this.ioImportText) this.ioImportText.value = '';
      if (this.ioFileInput) this.ioFileInput.value = '';
      this.setIoStatus('');

      if (typeof this.ioModal.showModal === 'function') {
        this.ioModal.showModal();
      } else {
        this.ioModal.setAttribute('open', '');
      }
    }

    closeImportExport() {
      if (!this.ioModal) return;
      if (typeof this.ioModal.close === 'function') {
        this.ioModal.close();
      } else {
        this.ioModal.removeAttribute('open');
      }
    }

    async copyExport() {
      if (!this.ioExportText) return;
      const text = this.ioExportText.value;
      try {
        await navigator.clipboard.writeText(text);
        this.setIoStatus(this.#lang.ioCopySuccess || 'Copied to clipboard.', 'success');
      } catch {
        // Clipboard write can be blocked; select the text so it can be copied by hand.
        this.ioExportText.focus();
        this.ioExportText.select();
        this.setIoStatus(this.#lang.ioCopyFail || 'Press Ctrl/Cmd+C to copy the selected text.', 'warning');
      }
    }

    downloadExport() {
      if (!this.ioExportText) return;
      const text = this.ioExportText.value;
      const blob = new Blob([text], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

      const link = document.createElement('a');
      link.href = url;
      link.download = `data-waster-history-${stamp}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();

      setTimeout(() => URL.revokeObjectURL(url), 1000);
      this.setIoStatus(this.#lang.ioDownloaded || 'Download started.', 'success');
    }

    async pasteImport() {
      if (!this.ioImportText) return;
      try {
        const text = await navigator.clipboard.readText();
        this.ioImportText.value = text;
        this.setIoStatus('');
      } catch {
        // readText is not available in every browser (e.g. Firefox blocks it).
        this.ioImportText.focus();
        this.setIoStatus(this.#lang.ioPasteFail ||
          'Couldn’t read the clipboard. Paste manually with Ctrl/Cmd+V.', 'warning');
      }
    }

    async loadImportFromFile(file) {
      if (!file || !this.ioImportText) return;
      try {
        this.ioImportText.value = await file.text();
        this.setIoStatus('');
      } catch {
        this.setIoStatus(this.#lang.ioFileReadError || 'Couldn’t read that file.', 'warning');
      }
    }

    // Coerce an arbitrary parsed object into a clean, known-shape record.
    normalizeRecord(raw) {
      const num = (value) => {
        const n = Number(value);
        return Number.isFinite(n) ? n : 0;
      };

      return {
        startedAt: num(raw.startedAt) || Date.now(),
        endedAt: num(raw.endedAt),
        durationMs: Math.max(0, num(raw.durationMs)),
        download: Boolean(raw.download),
        upload: Boolean(raw.upload),
        infinite: Boolean(raw.infinite),
        targetMB: num(raw.targetMB),
        totalMB: num(raw.totalMB),
        downloadedMB: num(raw.downloadedMB),
        uploadedMB: num(raw.uploadedMB),
        avgSpeedMBps: num(raw.avgSpeedMBps),
        threads: num(raw.threads),
        completed: Boolean(raw.completed)
      };
    }

    parseImportRecords(text) {
      const data = JSON.parse(text); // may throw — caller handles it

      let rawRecords;
      if (Array.isArray(data)) {
        rawRecords = data;
      } else if (data && Array.isArray(data.records)) {
        rawRecords = data.records;
      } else if (data && typeof data === 'object') {
        rawRecords = [data]; // a single record object
      } else {
        throw new Error('Unrecognized history format');
      }

      return rawRecords
        .filter((item) => item && typeof item === 'object')
        .map((item) => this.normalizeRecord(item));
    }

    applyImport(mode) {
      if (!this.ioImportText) return;

      const text = (this.ioImportText.value || '').trim();
      if (!text) {
        this.setIoStatus(this.#lang.ioImportEmpty || 'Nothing to import — paste your history first.', 'warning');
        return;
      }

      let records;
      try {
        records = this.parseImportRecords(text);
      } catch {
        this.setIoStatus(this.#lang.ioImportInvalid || 'That doesn’t look like valid history data.', 'warning');
        return;
      }

      if (records.length === 0) {
        this.setIoStatus(this.#lang.ioImportNone || 'No records found to import.', 'warning');
        return;
      }

      if (mode === 'merge') {
        const seen = new Set();
        const deduped = [];
        for (const record of this.#history.concat(records)) {
          const key = `${record.startedAt}|${record.endedAt}|${record.totalMB}`;
          if (seen.has(key)) continue;
          seen.add(key);
          deduped.push(record);
        }
        deduped.sort((a, b) => b.startedAt - a.startedAt);
        this.#history = deduped.slice(0, this.#maxRecords);
      } else {
        const sorted = records.slice().sort((a, b) => b.startedAt - a.startedAt);
        this.#history = sorted.slice(0, this.#maxRecords);
      }

      this.persistHistory();
      this.renderHistory();

      const count = this.#history.length;
      const template = mode === 'merge'
        ? (this.#lang.ioImportMerged || 'Merged — history now has {count} record(s).')
        : (this.#lang.ioImportReplaced || 'Imported {count} record(s).');
      this.setIoStatus(template.replace('{count}', String(count)), 'success');
    }

    formatDuration(ms) {
      if (!Number.isFinite(ms) || ms < 0) ms = 0;

      const totalSeconds = ms / 1000;
      const hours = Math.floor(totalSeconds / 3600);
      const minutes = Math.floor((totalSeconds % 3600) / 60);
      const seconds = totalSeconds % 60;
      const pad2 = (n) => String(n).padStart(2, '0');

      if (hours > 0) return `${hours}h ${pad2(minutes)}m ${pad2(Math.floor(seconds))}s`;
      if (minutes > 0) return `${minutes}m ${pad2(Math.floor(seconds))}s`;
      return `${seconds.toFixed(1)}s`;
    }

    formatTime(epoch) {
      return new Date(epoch).toLocaleTimeString();
    }

    formatDateTime(epoch) {
      return new Date(epoch).toLocaleString();
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    window.dataWaster = new DataWaster();
  });
})();
