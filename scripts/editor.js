const icon = key => `<i data-icon="${key}"></i>`
const toolButton = (id, title, glyph) =>
  `<button id="${id}" aria-label="${title}" title="${title}">${icon(glyph)}</button>`

const playback = `<div class="playback">
  <button id="play" aria-label="Play">${icon('Play')}${icon('Pause')}</button>
  <span id="time">0:00</span><input type="range" id="timeline" min="0" max="1" value="0" step="0.001" aria-label="Video position">
  <span id="length"></span><button id="mute" aria-label="Mute">${icon('Volume2')}${icon('VolumeX')}</button>
</div>`

const imageOutput = `<label class="field" for="mode">Processing mode
  <select id="mode">
    <option value="fast">Fast Mode</option>
    <option value="smart" selected>Smart Mode</option>
    <option value="high">High Quality Mode</option>
  </select></label>
  <p id="mode-note">Smart Mode analyzes the surround, matches local texture, and applies Poisson gradient blending.</p>
  <label class="field" for="format">Output format
  <select id="format"><option value="image/png">PNG</option><option value="image/jpeg">JPEG</option><option value="image/webp">WebP</option></select></label>
  <label class="slider-field" id="quality-field" hidden>Quality <output id="quality-value" for="quality">95%</output>
    <input type="range" id="quality" min="1" max="100" value="95">
  </label>`
const videoOutput = `<label class="field" for="mode">Processing mode
  <select id="mode">
    <option value="fast">Fast Mode</option>
    <option value="smart" selected>Smart Mode</option>
    <option value="high">High Quality Mode</option>
  </select></label>
  <p id="mode-note">Smart Mode adapts to background texture with temporal stabilization. High Quality adds optical-flow motion recovery.</p>`

export function editorPanel(kind) {
  const video = kind === 'video'
  const formats = video ? 'MP4, MOV or WebM' : 'JPG, JPEG, PNG or WebP'
  const accept = video ? '.mp4,.webm,.mov' : '.png,.jpeg,.jpg,.webp'
  return `<noscript>Please enable JavaScript to use the editor.</noscript>
    <input type="file" id="picker" hidden accept="${accept}" aria-label="Select a ${kind}">
    <div id="drop" class="drop">
      <div class="drop-main">
        <span class="drop-icon">${icon(video ? 'FileVideoCamera' : 'ImageUp')}</span>
        <h2>Drop ${video ? 'a video' : 'an image'} here</h2>
        <p>${formats} <span id="limits"></span></p>
        <button id="choose" class="button primary">${icon('FolderOpen')} Choose ${kind}</button>
        <button id="sample" class="text-link">Try a sample ${kind} ${icon('ArrowRight')}</button>
      </div>
      <div class="drop-foot">${icon('ShieldCheck')}Files stay on your device</div>
    </div>
    <div class="feedback" role="alert" id="error" hidden></div>
    <div class="feedback" role="status" id="notice" hidden></div>
    <div class="feedback" role="status" id="memory" hidden></div>
    <div id="busy" hidden>
      <div><span id="progress-text" role="status"></span><progress max="1" aria-label="Processing progress"></progress></div>
      <button id="cancel" class="button secondary">Cancel</button>
    </div>
    <div id="studio" hidden>
      <section class="workarea panel" aria-label="Media preview">
        <div class="file-row"><div><h2 id="filename" tabindex="-1"></h2><p id="metadata"></p></div>
          <button class="small-button" id="replace">${icon('FolderOpen')} Change file</button>
        </div>
        <div id="detect-card" class="detect-card" hidden role="status" aria-live="polite">
          <div class="detect-head">
            <span id="detect-status" class="detect-status"></span>
            <span id="detect-score" class="detect-score" hidden></span>
          </div>
          <div class="detect-meter" id="detect-meter" hidden><span id="detect-bar"></span></div>
          <p id="detect-detail" class="detect-detail"></p>
          <div class="detect-actions">
            <button type="button" id="adjust" class="small-button" hidden>${icon('SquareDashed')}Adjust Selection</button>
            <button type="button" id="redetect" class="small-button">${icon('ScanSearch')}Retry detection</button>
          </div>
        </div>
        <p id="provenance-note" class="provenance-note" hidden role="status"></p>
        <div id="viewport">
          <div id="stage">
            ${video ? '<video playsinline preload="auto" id="source" aria-label="Original video"></video><video playsinline preload="auto" hidden id="movie" aria-label="Processed video"></video>' : '<img id="source" alt="Original image" draggable="false"><img id="compare-base" alt="Cleaned image before enhancement" hidden draggable="false">'}
            <canvas id="mask"></canvas>
            <div id="comparison" class="comparison" data-compare hidden>
              ${video ? '' : '<img id="clean" alt="Repaired result" draggable="false">'}
              ${video ? '<img id="clean" alt="Repaired frame preview" hidden draggable="false">' : ''}
              <span class="tag before">Before</span><span class="tag after">After</span>
              <div class="divider"><span>${icon('ChevronLeft')}${icon('ChevronRight')}</span></div>
              <input type="range" value="50" min="0" max="100" aria-label="Before and after comparison">
            </div>
          </div>
        </div>
        ${video ? playback : ''}
        <div class="tools">
          <div>${toolButton('undo','Undo','Undo2')}${toolButton('redo','Redo','Redo2')}
            <button id="reset">${icon('RotateCcw')}Reset</button></div>
          <div>${toolButton('out','Zoom out','ZoomOut')}<button id="fit" title="Fit to view">100%</button>${toolButton('in','Zoom in','ZoomIn')}</div>
        </div>
        <div class="review" id="review" hidden>
          <div class="review-left">
            <button id="edit" class="small-button">${icon('SquareDashed')}Edit selection</button>
            <button id="zoom-fix" type="button" class="small-button" hidden>${icon('ZoomIn')}Inspect repair</button>
            <button id="rerun" type="button" class="small-button rerun-btn" hidden>${icon('Sparkles')}Re-run</button>
          </div>
          ${video
            ? '<div class="switches" id="switches"><button id="original" aria-pressed="false">Original</button><button id="processed" aria-pressed="true">Processed</button><button id="split-view" type="button" aria-pressed="false">Split</button></div>'
            : '<div class="switches" id="compare-mode" hidden><button id="cmp-original" type="button" aria-pressed="true">Original vs. After</button><button id="cmp-cleaned" type="button" aria-pressed="false">Cleaned vs. Enhanced</button></div>'}
        </div>
        <p id="hint">Drag to select a region or choose a corner. Use the handles to resize it.</p>
      </section>
      <section class="settings panel" aria-label="Editing controls">
        <div class="settings-group">
          <details id="selection-panel" class="selection-panel" open>
          <summary class="selection-summary">Selection</summary>
          <div class="switches tool-grid">
            <button id="auto" aria-pressed="true">${icon('ScanSearch')}Auto Snap</button>
            <button id="lasso" aria-pressed="false">${icon('Lasso')}Lasso</button>
            <button id="magnetic" aria-pressed="false">${icon('Magnet')}Magnetic</button>
            <button id="brush" aria-pressed="false">${icon('Brush')}Smart Brush</button>
            <button id="eraser" aria-pressed="false">${icon('Eraser')}Eraser</button>
            <button id="rect" aria-pressed="false">${icon('SquareDashed')}Rectangle</button>
          </div>
          <label id="size-field" class="slider-field" hidden>Brush size <output id="size-value" for="size">40 px</output>
            <input id="size" type="range" min="1" max="200" value="40">
          </label>
          <details class="refine-panel" open>
            <summary>Mask refinement</summary>
            <label class="slider-field">Sensitivity <output id="sensitivity-value" for="sensitivity">55%</output>
              <input id="sensitivity" type="range" min="10" max="100" value="55">
            </label>
            <label class="slider-field">Expansion <output id="expansion-value" for="expansion">2 px</output>
              <input id="expansion" type="range" min="-4" max="12" value="2">
            </label>
            <label class="slider-field">Edge feathering <output id="feather-value" for="feather">2 px</output>
              <input id="feather" type="range" min="0" max="10" value="2">
            </label>
            <label class="slider-field">Contour smoothing <output id="smoothing-value" for="smoothing">1</output>
              <input id="smoothing" type="range" min="0" max="5" value="1">
            </label>
            <label class="slider-field">Mask opacity <output id="opacity-value" for="opacity">48%</output>
              <input id="opacity" type="range" min="10" max="90" value="48">
            </label>
          </details>
          <label class="field" for="preset">Corner preset
            <select id="preset">
              <option value="">Custom</option><option value="bottom-right">Bottom right</option>
              <option value="bottom-left">Bottom left</option><option value="top-right">Top right</option><option value="top-left">Top left</option>
            </select>
          </label>
          <div class="dimensions">
            <label>Width (px)<input id="width" type="number" inputmode="numeric" min="1" disabled></label>
            <label>Height (px)<input id="height" type="number" inputmode="numeric" min="1" disabled></label>
          </div>
          </details>
        </div>
        <div class="settings-group">${video ? videoOutput : imageOutput}</div>
        <div class="settings-group">
          <label class="permission"><input type="checkbox" id="permission">I confirm removal of this visible logo is authorized under applicable provider terms and I will preserve required AI disclosures and provenance signals (such as SynthID).</label>
          ${video ? `<button id="preview" class="button secondary">${icon('Eye')}Preview frame</button>` : ''}
          <button id="process" class="button primary">${icon('Sparkles')}Remove Logo</button>
          <a id="download" class="button primary" hidden download>${icon('Download')}Download ${kind}</a>
          <p id="saved-info" hidden></p>
          <p id="dl-note" class="dl-note" hidden></p>
        </div>
        <div class="settings-group export-panel" id="export-panel" hidden>
          <h2>Resolution &amp; Enhancement</h2>
          <label class="field" for="export-res">Output resolution
            <select id="export-res">
              ${video
                ? `<option value="original">Original resolution</option>
                   <option value="720p">720p HD</option>
                   <option value="1080p">1080p Full HD</option>
                   <option value="1440p">1440p QHD</option>
                   <option value="2160p">2160p 4K Ultra HD</option>`
                : `<option value="original">Original resolution</option>
                   <option value="1.5x">1.5× upscale</option>
                   <option value="2x">2× upscale</option>
                   <option value="3x">3× upscale</option>
                   <option value="4x">4× upscale</option>
                   <option value="custom">Custom resolution</option>`}
            </select>
          </label>
          ${video ? '' : `<div id="custom-res" class="custom-res" hidden>
            <div class="dimensions">
              <label>Width<input id="custom-w" type="number" inputmode="numeric" min="1" max="8192"></label>
              <label>Height<input id="custom-h" type="number" inputmode="numeric" min="1" max="8192"></label>
            </div>
            <label class="check-row"><input id="lock-aspect" type="checkbox" checked>Lock aspect ratio</label>
          </div>`}
          <p id="export-dims" class="export-dims"></p>
          <label class="field" for="upscale-mode">Upscaling mode
            <select id="upscale-mode">
              <option value="fast">Fast Mode (Bicubic)</option>
              <option value="smart" selected>Smart Mode (Lanczos + adaptive)</option>
              <option value="ai-ultra">AI Ultra Mode (if local model available)</option>
            </select>
          </label>
          <p id="upscale-note" class="export-note" hidden></p>
          <div class="enhance-checks">
            <label class="check-row"><input id="enh-sharpen" type="checkbox">Adaptive sharpening &amp; detail</label>
            <label class="check-row"><input id="enh-denoise" type="checkbox">Noise reduction${video ? ' (temporal)' : ''}</label>
            <label class="check-row"><input id="enh-deblock" type="checkbox">Compression artifact reduction</label>
          </div>
          ${video ? `<label class="slider-field" id="bitrate-field">Output bitrate <output id="bitrate-value" for="bitrate">8.5 Mbps</output>
            <input id="bitrate" type="range" min="1" max="45" step="0.5" value="8.5">
          </label>` : ''}
          <p id="export-est" class="export-dims"></p>
          <p id="export-mem" class="export-warn" hidden></p>
          <p class="export-note">Increasing pixel dimensions uses conventional interpolation and cannot restore missing original details.</p>
          <p id="enhance-stale" class="export-note stale-note" hidden>Settings changed — click Re-apply enhancement to update your download.</p>
          <button id="enhance" type="button" class="button secondary" hidden>${icon('Maximize2')}Apply enhancement</button>
        </div>
      </section>
    </div>`
}
